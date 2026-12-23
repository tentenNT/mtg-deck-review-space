import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import {
analyze,
buildPacket,
cardInfoOf,
createLatestRequestGuard,
dispName,
fmt0,
fmt1,
jaName,
manaAltStr,
packetSourceLine,
BASIC_JA,
CATALOG,
DATASET,
type Analysis,
type CardRow,
} from "./analysis";
import { parseMarkdownBlocks, type InlineSegment } from "./markdown";
import { withJudgeRetry } from "./judgeRetry";
import { cooldownLine, itemLine, summarizeStats } from "./statsStatus";
import {
  buildStatsOverlay,
  isStatsStale,
  mockJudgeStatsState,
  type StatsOverlay,
} from "./statsData";
import {
  BASIC_NAMES,
  buildMockDeckText,
  canJudge,
  createDeckAutosave,
  EMPTY_BASICS,
  mainTotal,
  MAX_BASICS_PER_COLOR,
  stepBasics,
  type Basics,
  type PoolCard,
} from "./mockdeck";

const FIELDS = actionFields<typeof Actions>();

type Review = ApiResponse<typeof api, "listReviews">["reviews"][number];
type Tab = "create" | "mock" | "history" | "help";

const COLOR_JA: Record<string, string> = { W: "白", U: "青", B: "黒", R: "赤", G: "緑" };

function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
}

export function App() {
  // 初回オープンで履歴第1号（2026-12-20サンプル）を投入させる
  useReviews();
  const [tab, setTab] = useState<Tab>("create");
  const [detailId, setDetailId] = useState<number | null>(null);

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-3xl px-4 pb-44">
        {tab === "create" && <CreateTab onSaved={() => setTab("history")} />}
        {tab === "mock" && <MockTab onSaved={() => setTab("history")} />}
        {tab === "history" &&
          (detailId === null ? (
            <HistoryTab onOpen={setDetailId} />
          ) : (
            <DetailTab id={detailId} onBack={() => setDetailId(null)} />
          ))}
        {tab === "help" && <HelpTab />}
      </main>
      <nav
        aria-label="タブ"
        className="fixed inset-x-0 bottom-0 border-t border-[var(--border)] bg-[var(--surface)] pb-safe"
      >
        <div className="mx-auto grid max-w-3xl grid-cols-4">
          {(
            [
              ["create", "レビュー作成"],
              ["mock", "モックドラフト"],
              ["history", "履歴"],
              ["help", "使い方"],
            ] as [Tab, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={tab === key}
              onClick={() => {
                setTab(key);
                if (key !== "history") setDetailId(null);
              }}
              className={`min-h-12 py-3 text-sm font-medium ${
                tab === key ? "text-[var(--accent)]" : "text-[var(--dim)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}

type FetchedDraft = ApiResponse<typeof api, "fetchDraft">;

function deckSectionLines(f: FetchedDraft | null, selected: number): string[] {
  if (!f || !f.ok) return [];
  const lines: string[] = [];
  if (f.decks.length > 1) {
    const how =
      selected === f.mainDeckIndex
        ? f.mainDeckSpecified
          ? "URLで指定されたデッキ"
          : "最後に使用したデッキ"
        : "切り替えで選択したデッキ";
    lines.push(`主対象: デッキ${selected}（${how}）`);
    lines.push(...f.summaryLines, ...f.diffLines);
  }
  if (f.provisional) lines.push("戦績は暫定（イベント進行中）");
  return lines;
}

const MOCK_RECORD = "モックドラフト（対戦結果なし）";

// 17Lands統計キャッシュのオーバーレイ。読み込み中・失敗時はnullで、
// 分析は静的事前計算の数値で続く（判定を止めない）。
function useStatsOverlay(): StatsOverlay | null {
  const query = useQuery({
    queryKey: ["stats"],
    queryFn: () => api.getStats({}),
    staleTime: 5 * 60 * 1000,
  });
  return useMemo(
    () => (query.data ? buildStatsOverlay(query.data) : null),
    [query.data],
  );
}

function MockTab({ onSaved }: { onSaved: () => void }) {
  const queryClient = useQueryClient();
  const stats = useStatsOverlay();
  const [url, setUrl] = useState("");
  const [draftId, setDraftId] = useState("");
  const [pool, setPool] = useState<PoolCard[]>([]);
  const [picklogText, setPicklogText] = useState("");
  const [side, setSide] = useState<Set<number>>(new Set());
  const [basics, setBasics] = useState<Basics>(EMPTY_BASICS);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [judgeResult, setJudgeResult] = useState<{
    judgment: string;
    pickReview: string;
    cached: boolean;
    packet: string;
    // 判定生成時点の統計の版。分析は統計に追随して自動再計算されるため、
    // 統計更新後に分析と判定の統計時点が食い違う場合の明示に使う。
    statsStamp: string | null;
  } | null>(null);
  const [judgeError, setJudgeError] = useState("");
  // 保存失敗の表示（失敗した最新状態は自動保存側が保持し、再試行できる）。
  const [saveError, setSaveError] = useState("");
  // 復元に失敗した取得結果。再試行で復元からやり直すために保持する。
  const [pendingRestore, setPendingRestore] = useState<ApiResponse<
    typeof api,
    "fetchMockDraft"
  > | null>(null);
  const [restoreError, setRestoreError] = useState("");
  const [restoring, setRestoring] = useState(false);
  const judgeGuardRef = useRef(createLatestRequestGuard());
  // 構築状態の自動保存。タブ切り替え（アンマウント）や別ドラフト読み込みで
  // 保存待ちの変更を失わないよう、flush を明示的に呼ぶ。
  // 保存失敗は表示し、再試行の導線を出す（無言で消えたことにしない）。
  const autosaveRef = useRef(
    createDeckAutosave((s) => api.saveMockDeck(s), 600, (status) => {
      if (status.kind === "failed") {
        setSaveError(
          `構築状態の保存に失敗しました: ${status.error instanceof Error ? status.error.message : String(status.error)}。変更は保持されています。再試行してください。`,
        );
      } else {
        setSaveError("");
      }
    }),
  );

  useEffect(() => {
    const autosave = autosaveRef.current;
    const onBeforeUnload = () => {
      void autosave.flush().catch(() => {});
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      void autosave.dispose().catch(() => {});
    };
  }, []);

  // 取得したプールを画面へ反映する前に、保存済みの構築状態を復元する。
  // 復元に失敗したら初期状態へ戻して保存を有効化せず、失敗を通知して
  // 再試行できるようにする（保存済み構築を無言で空に上書きしないため）。
  const applyFetched = async (r: ApiResponse<typeof api, "fetchMockDraft">) => {
    setRestoring(true);
    try {
      const saved = await api.getMockDeck({ draftId: r.draftId });
      setDraftId(r.draftId);
      setPool(r.pool);
      setPicklogText(r.picklogText);
      setSide(new Set(saved.sideIndexes));
      setBasics(saved.basics);
      setJudgeResult(null);
      setJudgeError("");
      judgeGuardRef.current.begin();
      // 復元が成功してから保存対象を切り替え、有効化する。
      autosaveRef.current.markReady(r.draftId);
      setLoaded(true);
      setPendingRestore(null);
      setRestoreError("");
      setNotice(
        (r.cached
          ? "キャッシュから読み込みました（17Landsへ再取得していません）。"
          : "17Landsから取得しました（次回からはキャッシュを使います）。") +
          ` ${r.expansion}、${r.pickCount}ピック。カード画像をクリックするとメイン／サイドが切り替わります。`,
      );
    } catch (e) {
      setNotice("");
      setPendingRestore(r);
      setRestoreError(
        `保存済みの構築状態を読み込めませんでした: ${e instanceof Error ? e.message : String(e)}。保存済みの構築を上書きしないよう、自動保存は止めたままです。再試行してください。`,
      );
      // 表示中のドラフトが復元済みのままなら、その自動保存だけ再開する。
      autosaveRef.current.resumeAfterFetchError();
    } finally {
      setRestoring(false);
    }
  };

  const fetchMock = useMutation({
    mutationFn: () => api.fetchMockDraft({ url: url.trim() }),
    onMutate: async () => {
      // 読み込み開始時に自動保存を止め、保存待ち分は現在のドラフトへ保存する。
      // 保存に失敗しても読み込み自体は止めない（失敗は表示し、状態は保持される）。
      judgeGuardRef.current.begin();
      try {
        await autosaveRef.current.suspendForFetch();
      } catch {
        // 失敗表示は自動保存の状態通知で行われる
      }
    },
    onSuccess: async (r) => {
      if (!r.ok) {
        setError(r.error);
        setNotice("");
        autosaveRef.current.resumeAfterFetchError();
        return;
      }
      setError("");
      await applyFetched(r);
    },
    onError: (e) => {
      setNotice("");
      setError(
        `取得できませんでした: ${e instanceof Error ? e.message : String(e)}。時間を置いて再試行してください。`,
      );
      // 取得エラー時も、表示中の復元済みドラフトの自動保存を再開する。
      autosaveRef.current.resumeAfterFetchError();
    },
  });

  const retryRestore = () => {
    if (!pendingRestore || restoring) return;
    void applyFetched(pendingRestore);
  };

  const retrySave = () => {
    void autosaveRef.current.retry().catch(() => {
      // 失敗表示は自動保存の状態通知で行われる
    });
  };

  // 構築状態の変更を画面へ反映し、自動保存へ渡す。
  // デッキが変わったら進行中の判定を無効化し、古い判定結果も消す
  // （変更前のデッキに対する判定が「履歴に保存しました」として残らないため）。
  const commitDeck = (nextSide: Set<number>, nextBasics: Basics) => {
    judgeGuardRef.current.begin();
    setJudgeResult(null);
    setJudgeError("");
    setSide(nextSide);
    setBasics(nextBasics);
    autosaveRef.current.schedule({
      draftId,
      sideIndexes: [...nextSide],
      basics: nextBasics,
    });
  };

  const deckText = useMemo(
    () => (loaded ? buildMockDeckText(pool, side, basics) : ""),
    [loaded, pool, side, basics],
  );
  const analysis = useMemo(
    () => (loaded ? analyze(deckText, MOCK_RECORD, picklogText, [], stats) : null),
    [loaded, deckText, picklogText, stats],
  );
  // 分析は現在の統計で自動再計算される。判定文が古い統計時点のままなら
  // 不整合を明示する（判定は自動で再生成しない）。
  const judgeStatsState = mockJudgeStatsState(
    judgeResult?.statsStamp ?? null,
    stats?.stamp ?? null,
    judgeResult !== null,
  );
  const total = loaded ? mainTotal(pool, side, basics) : 0;
  const judgeable = loaded && canJudge(pool, side, basics);

  const judge = useMutation({
    mutationFn: (vars: {
      analysis: Analysis;
      deckText: string;
      force: boolean;
      seq: number;
      statsStamp: string | null;
    }) =>
      withJudgeRetry(vars.force, () =>
        api.judgeDraft({
          draftId,
          deckIndex: 0,
          packet: buildPacket(vars.analysis),
          deckText: vars.deckText,
          record: MOCK_RECORD,
          picklogText,
          pickFlags: vars.analysis.picklogFlags.join("\n"),
          deckSummary: "",
          diffSummary: "",
          reviewDate: todayJst(),
          force: vars.force,
        }),
      ),
    onSuccess: (r, vars) => {
      if (!judgeGuardRef.current.isCurrent(vars.seq)) return;
      if (!r.ok) {
        setJudgeError(r.error);
        return;
      }
      setJudgeError("");
      setJudgeResult({
        judgment: r.judgment,
        pickReview: r.pickReview,
        cached: r.cached,
        packet: r.packet,
        statsStamp: vars.statsStamp,
      });
      void queryClient.invalidateQueries({ queryKey: ["reviews"] });
    },
    onError: (e, vars) => {
      if (!judgeGuardRef.current.isCurrent(vars.seq)) return;
      setJudgeError(`判定できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    },
  });

  const startJudge = (force: boolean) => {
    if (!analysis || !judgeable) return;
    const seq = judgeGuardRef.current.begin();
    judge.mutate({ analysis, deckText, force, seq, statsStamp: stats?.stamp ?? null });
  };

  const toggleCard = (index: number) => {
    const next = new Set(side);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    commitDeck(next, basics);
  };

  const sortedPool = useMemo(
    () =>
      [...pool].sort((a, b) => {
        const ca = cardInfoOf(a.name)?.cmc ?? 99;
        const cb = cardInfoOf(b.name)?.cmc ?? 99;
        return ca - cb || a.index - b.index;
      }),
    [pool],
  );
  const mainCards = sortedPool.filter((c) => !side.has(c.index));
  const sideCards = sortedPool.filter((c) => side.has(c.index));

  const tile = (card: PoolCard) => {
    const info = cardInfoOf(card.name);
    return (
      <button
        key={card.index}
        type="button"
        onClick={() => toggleCard(card.index)}
        aria-label={`${jaName(card.name)}を${side.has(card.index) ? "メインへ戻す" : "サイドボードへ移す"}`}
        className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] text-left"
      >
        {card.image ? (
          <img src={card.image} alt={jaName(card.name)} loading="lazy" className="aspect-[488/680] w-full object-cover" />
        ) : (
          <span className="flex aspect-[488/680] w-full items-center justify-center p-2 text-center text-xs">
            {jaName(card.name)}
          </span>
        )}
        <span className="block px-1 py-1 text-[11px] leading-tight">
          {jaName(card.name)}
          {info ? ` / GIH ${fmt1(info.gih * 100)}%` : ""}
        </span>
      </button>
    );
  };

  return (
    <section className="pt-4">
      <h1 className="text-xl font-bold">モックドラフト</h1>
      <p className="mt-1 text-sm text-[var(--dim)]">
        17Landsのモックドラフト（site_draft_replay）URLを貼ると、ピックしたカードが全てメインデッキに入った状態で並びます。カード画像をクリックするとサイドボードへ移り、もう一度クリックで戻ります。基本地形を足して40枚以上にすると判定できます。
      </p>
      <div className="mt-3 flex gap-2">
        <input
          {...FIELDS.fetchMockDraft.url}
          aria-label="モックドラフトURL"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://www.17lands.com/site_draft_replay/<draft_id>/1/1"
          className="min-h-11 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 text-sm"
        />
        <button
          type="button"
          disabled={fetchMock.isPending || restoring || url.trim() === ""}
          onClick={() => fetchMock.mutate()}
          className="min-h-11 rounded-[var(--radius)] bg-[var(--accent)] px-4 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
        >
          {fetchMock.isPending || restoring ? "取得中…" : "プールを取得"}
        </button>
      </div>
      {notice && (
        <p role="status" className="mt-2 text-sm text-[var(--dim)]">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}
      {restoreError && (
        <div className="mt-2">
          <p role="alert" className="rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]">
            {restoreError}
          </p>
          <button
            type="button"
            disabled={restoring}
            onClick={retryRestore}
            className="mt-2 min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)] disabled:opacity-50"
          >
            {restoring ? "読み込み中…" : "構築状態の読み込みを再試行"}
          </button>
        </div>
      )}
      {saveError && (
        <div className="mt-2">
          <p role="alert" className="rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]">
            {saveError}
          </p>
          <button
            type="button"
            onClick={retrySave}
            className="mt-2 min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)]"
          >
            保存を再試行
          </button>
        </div>
      )}

      {loaded && analysis && (
        <>
          <SectionTitle>デッキ概要</SectionTitle>
          <div className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 text-sm">
            <p>
              メイン <strong>{total}枚</strong>（呪文{analysis.spells}・土地{analysis.lands}）／
              サイド {sideCards.length}枚
              {total < 40 ? `／あと${40 - total}枚で判定できます` : ""}
            </p>
            <p className="mt-1">
              色 {analysis.displayPair || "未確定"}／平均GIH {fmt1(analysis.avgGih * 100)}%／除去{" "}
              {analysis.removal}枚／2マナ生物 {analysis.twoDrop}枚
            </p>
            <p className="mt-1">
              マナ源:{" "}
              {["W", "U", "B", "R", "G", "C"]
                .filter((c) => (analysis.manaSources[c] ?? 0) > 0 || (analysis.manaPips[c] ?? 0) > 0)
                .map((c) => `${c}源${analysis.manaSources[c] ?? 0}/ピップ${fmt1(analysis.manaPips[c] ?? 0)}`)
                .join(" ") || "なし"}
              {manaAltStr(analysis.manaAltPips) &&
                ` 代替ピップ ${manaAltStr(analysis.manaAltPips)}`}
            </p>
            <p className="mt-1">
              カーブ: {analysis.curve.map(([cmc, n]) => `${cmc}:${n}`).join(" ")}
            </p>
            <p className="mt-1 text-xs text-[var(--dim)]">
              分析の統計:{" "}
              {analysis.statsSourceLine || "静的事前計算（17Lands統計は未取得）"}
            </p>
            {analysis.missingCount > 0 && (
              <p className="mt-1 text-[var(--danger)]">
                未照合カードが{analysis.missingCount}枚あります（{analysis.missing.join("、")}）。
              </p>
            )}
          </div>

          <SectionTitle>基本地形</SectionTitle>
          <div className="mt-2 grid grid-cols-5 gap-2">
            {(["W", "U", "B", "R", "G"] as (keyof Basics)[]).map((color) => (
              <div
                key={color}
                className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-2 text-center"
              >
                <p className="text-xs text-[var(--dim)]">
                  {BASIC_JA[BASIC_NAMES[color]]}（{COLOR_JA[color]}）
                </p>
                <p className="text-lg font-bold">{basics[color]}</p>
                <div className="flex justify-center gap-1">
                  <button
                    type="button"
                    aria-label={`${BASIC_JA[BASIC_NAMES[color]]}を減らす`}
                    disabled={basics[color] <= 0}
                    onClick={() => commitDeck(side, stepBasics(basics, color, -1))}
                    className="min-h-9 min-w-9 rounded border border-[var(--border)] text-sm disabled:opacity-40"
                  >
                    −
                  </button>
                  <button
                    type="button"
                    aria-label={`${BASIC_JA[BASIC_NAMES[color]]}を増やす`}
                    disabled={basics[color] >= MAX_BASICS_PER_COLOR}
                    onClick={() => commitDeck(side, stepBasics(basics, color, 1))}
                    className="min-h-9 min-w-9 rounded border border-[var(--border)] text-sm disabled:opacity-40"
                  >
                    ＋
                  </button>
                </div>
              </div>
            ))}
          </div>

          <SectionTitle>メインデッキ（{mainCards.length}枚）</SectionTitle>
          <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-4">{mainCards.map(tile)}</div>

          <SectionTitle>サイドボード（{sideCards.length}枚）</SectionTitle>
          {sideCards.length ? (
            <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-4">{sideCards.map(tile)}</div>
          ) : (
            <p className="mt-1 text-sm text-[var(--dim)]">サイドボードは空です。</p>
          )}

          <div className="mt-6">
            <button
              type="button"
              disabled={!judgeable || judge.isPending}
              onClick={() => startJudge(false)}
              className="min-h-12 w-full rounded-[var(--radius)] bg-[var(--accent)] px-4 py-3 text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
            >
              {judge.isPending
                ? "判定中…"
                : judgeable
                  ? "このデッキで判定する"
                  : `40枚以上にしてください（現在${total}枚）`}
            </button>
            {judge.isPending && (
              <p className="mt-2 text-sm text-[var(--dim)]">判定中です。少しお待ちください…</p>
            )}
            {judgeError && (
              <div className="mt-2">
                <p role="alert" className="rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]">
                  {judgeError}
                </p>
                <button
                  type="button"
                  disabled={judge.isPending}
                  onClick={() => startJudge(false)}
                  className="mt-2 min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)] disabled:opacity-50"
                >
                  判定を再試行
                </button>
              </div>
            )}
            {judgeStatsState === "mismatched" && (
              <div
                role="alert"
                className="mt-2 rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm"
              >
                <p>
                  統計が更新されています。表示中の分析は現在の統計による再分析ですが、下の判定文は更新前の統計を使った結果です。判定は自動で再生成していません。
                </p>
                <button
                  type="button"
                  disabled={!judgeable || judge.isPending}
                  onClick={() => startJudge(false)}
                  className="mt-2 min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)] disabled:opacity-50"
                >
                  現在の統計で判定する
                </button>
              </div>
            )}
            {judgeResult && (
              <div className="mt-2">
                <p className="text-xs text-[var(--dim)]">
                  {judgeResult.cached
                    ? "保存済みの判定です（再生成していません）。履歴にも保存されています。"
                    : "判定を生成し、履歴に保存しました。"}
                </p>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  {judgeResult.packet
                    ? `判定の根拠: ${packetSourceLine(judgeResult.packet)}`
                    : "判定パケット未保存（旧形式）のため、判定時点の統計は表示できません。"}
                </p>
                <h3 className="mt-3 text-sm font-bold">判定文（自動）</h3>
                <div className="mt-2">
                  <MarkdownView text={judgeResult.judgment} />
                </div>
                <h3 className="mt-4 text-sm font-bold">ピックレビュー（自動）</h3>
                <div className="mt-2">
                  <MarkdownView text={judgeResult.pickReview} />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={onSaved}
                    className="min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)]"
                  >
                    履歴で開く
                  </button>
                  <button
                    type="button"
                    disabled={judge.isPending}
                    onClick={() => startJudge(true)}
                    className="min-h-11 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm font-bold text-[var(--dim)] disabled:opacity-50"
                  >
                    再判定する
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}


// 17Lands統計キャッシュの状態表示と取得ボタン（Issue #30 第2単位）。
// 取得は約84秒かかるため、クライアント通信が先に切れることがある。その
// 場合は取得を再実行せず、状態を再取得して実態を表示する。二重取得は
// サーバー側のクールダウン24時間と単一実行で防がれている。
function StatsPanel() {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const status = useQuery({
    queryKey: ["statsStatus"],
    queryFn: () => api.getStatsStatus({}),
    // 取得中は状態を追跡する（通信断の後も実態に追随するため）
    refetchInterval: (query) => (query.state.data?.fetching ? 5000 : false),
  });
  const fetchStats = useMutation({
    mutationFn: () => api.fetchStats({}),
    onSuccess: (r) => {
      if (!r.started) {
        setNotice(r.error || "クールダウン中のため取得を開始しませんでした。");
      } else {
        const failed = r.items.filter((i) => i.status !== "ok");
        setNotice(
          failed.length === 0
            ? "17Lands統計を取得しました。"
            : `取得が完了しましたが、${failed.length}項目が失敗または未取得です。項目ごとの状態を確認してください。`,
        );
      }
      void queryClient.invalidateQueries({ queryKey: ["statsStatus"] });
      void queryClient.invalidateQueries({ queryKey: ["stats"] });
    },
    onError: (e) => {
      // 通信が切れてもサーバー側の取得は続いている可能性がある。再実行は
      // せず、状態を再取得して表示を実態に合わせる。
      setNotice(
        `取得の応答を受け取れませんでした（${e instanceof Error ? e.message : String(e)}）。サーバー側で取得が続いている可能性があるため、再実行はせず状態を確認します。`,
      );
      void queryClient.invalidateQueries({ queryKey: ["statsStatus"] });
      void queryClient.invalidateQueries({ queryKey: ["stats"] });
    },
  });

  const data = status.data;
  const summary = data ? summarizeStats(data) : null;
  const busy = fetchStats.isPending || (data?.fetching ?? false);
  const canFetch = (data?.canFetch ?? false) && !busy;

  return (
    <details className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
      <summary className="min-h-9 cursor-pointer py-1 text-sm font-medium">
        17Lands統計データ
        {summary && (
          <span className="ml-2 text-xs font-normal text-[var(--dim)]">
            {summary.headline}／{summary.sourceLine}
          </span>
        )}
      </summary>
      <div className="mt-2 text-sm">
        {status.isPending && <p className="text-[var(--dim)]">状態を読み込み中…</p>}
        {status.isError && (
          <p role="alert" className="text-[var(--danger)]">
            状態を取得できませんでした。判定は既存データで続けられます。
          </p>
        )}
        {data && summary && (
          <>
            <p className="text-[var(--dim)]">{summary.sourceLine}</p>
            {summary.failedWithoutCache.length > 0 && !data.fetching && (
              <p className="mt-1">
                取得に失敗し、保持データがない項目があります。判定は既存データで続けられます。
              </p>
            )}
            {summary.unfetched.length > 0 && !data.fetching && (
              <p className="mt-1">
                未取得の項目があります。判定は既存データで続けられますが、下のボタンで取得できます。
              </p>
            )}
            <ul className="mt-2 space-y-0.5 text-xs text-[var(--dim)]">
              {data.items.map((item) => (
                <li key={item.key} className={item.state === "error" ? "text-[var(--danger)]" : undefined}>
                  {itemLine(item)}
                </li>
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!canFetch}
                onClick={() => {
                  setNotice("");
                  fetchStats.mutate();
                }}
                className="min-h-12 rounded-[var(--radius)] bg-[var(--accent)] px-4 py-3 text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
              >
                {busy ? "取得中…" : "17Lands統計を取得"}
              </button>
              <span className="text-xs text-[var(--dim)]">
                {busy
                  ? "取得中です（目安は約1分半）。この画面を閉じてもサーバー側で続きます。"
                  : data.canFetch
                    ? "13項目を6秒間隔で取得します（目安は約1分半）。取得は24時間に1回までです。"
                    : cooldownLine(data, new Date())}
              </span>
            </div>
          </>
        )}
        {notice && (
          <p role="status" className="mt-2 text-sm text-[var(--dim)]">
            {notice}
          </p>
        )}
      </div>
    </details>
  );
}

function CreateTab({ onSaved }: { onSaved: () => void }) {
  const queryClient = useQueryClient();
  const stats = useStatsOverlay();
  const [record, setRecord] = useState("");
  const [picklogText, setPicklogText] = useState("");
  const [draftUrl, setDraftUrl] = useState("");
  const [fetchNotice, setFetchNotice] = useState("");
  const [fetchError, setFetchError] = useState("");
  const [fetched, setFetched] = useState<FetchedDraft | null>(null);
  const [selectedDeck, setSelectedDeck] = useState(-1);
  const [result, setResult] = useState<Analysis | null>(null);
  const [judgeResult, setJudgeResult] = useState<{
    judgment: string;
    pickReview: string;
    cached: boolean;
    packet: string;
  } | null>(null);
  const [judgeError, setJudgeError] = useState("");
  // 表示中の分析がどの版の統計で計算されたか。統計更新後に古い分析を
  // そのまま見せ続けず、明示と再分析の導線を出すために保持する。
  const [resultStatsStamp, setResultStatsStamp] = useState<string | null>(null);
  const [reanalyzedNotice, setReanalyzedNotice] = useState("");
  // 判定リクエストの最新性ガード。デッキ切り替えや別ドラフト取得の後に
  // 古いリクエストが遅れて完了しても、現在の表示を上書きしないために使う。
  const judgeGuardRef = useRef(createLatestRequestGuard());

  // 自動判定: 分析のたびに呼ぶが、生成はドラフト＋デッキごとに1回だけ。
  // 保存済みの判定がある場合はそれが返る（再判定は force のときだけ）。
  const judge = useMutation({
    mutationFn: (vars: {
      f: FetchedDraft;
      deckIndex: number;
      analysis: Analysis;
      force: boolean;
      seq: number;
    }) => {
      const deck = vars.f.decks.find((d) => d.index === vars.deckIndex);
      return withJudgeRetry(vars.force, () =>
        api.judgeDraft({
          draftId: vars.f.draftId,
          deckIndex: vars.deckIndex,
          packet: buildPacket(vars.analysis),
          deckText: deck?.deckText ?? "",
          record: vars.f.record,
          picklogText: vars.f.picklogText,
          pickFlags: vars.analysis.picklogFlags.join("\n"),
          deckSummary: vars.f.summaryLines.join("\n"),
          diffSummary: vars.f.diffLines.join("\n"),
          reviewDate: todayJst(),
          force: vars.force,
        }),
      );
    },
    onSuccess: (r, vars) => {
      // 現在表示中の対象に対する最新リクエストの場合だけ画面へ反映する。
      if (!judgeGuardRef.current.isCurrent(vars.seq)) return;
      if (!r.ok) {
        setJudgeError(r.error);
        return;
      }
      setJudgeError("");
      setJudgeResult({ judgment: r.judgment, pickReview: r.pickReview, cached: r.cached, packet: r.packet });
      void queryClient.invalidateQueries({ queryKey: ["reviews"] });
    },
    onError: (e, vars) => {
      if (!judgeGuardRef.current.isCurrent(vars.seq)) return;
      setJudgeError(`判定できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    },
  });

  const startJudge = (vars: {
    f: FetchedDraft;
    deckIndex: number;
    analysis: Analysis;
    force: boolean;
  }) => {
    const seq = judgeGuardRef.current.begin();
    judge.mutate({ ...vars, seq });
  };

  const fetchDraft = useMutation({
    mutationFn: () => api.fetchDraft({ url: draftUrl.trim() }),
    onSuccess: (r) => {
      if (!r.ok) {
        setFetchError(r.error);
        setFetchNotice("");
        return;
      }
      setFetchError("");
      setFetched(r);
      setSelectedDeck(r.mainDeckIndex);
      const main = r.decks.find((d) => d.index === r.mainDeckIndex) ?? r.decks[0];
      const text = main?.deckText ?? "";
      setRecord(r.record);
      setPicklogText(r.picklogText);
      const analysis = analyze(text, r.record, r.picklogText, deckSectionLines(r, r.mainDeckIndex), stats);
      setResult(analysis);
      setResultStatsStamp(stats?.stamp ?? null);
      setReanalyzedNotice("");
      setJudgeResult(null);
      setJudgeError("");
      startJudge({ f: r, deckIndex: r.mainDeckIndex, analysis, force: false });
      setFetchNotice(
        (r.cached
          ? "キャッシュから読み込みました（17Landsへ再取得していません）。"
          : "17Landsから取得しました（次回からはキャッシュを使います）。") +
          ` ${r.format} ${r.colors} ${r.record}、デッキ${r.decks.length}件、${r.pickCount}ピック。主対象はデッキ${r.mainDeckIndex}です。`,
      );
    },
    onError: (e) => {
      setFetchNotice("");
      setFetchError(
        `取得できませんでした: ${e instanceof Error ? e.message : String(e)}。時間を置いて再試行してください。`,
      );
    },
  });

  const switchDeck = (index: number) => {
    if (!fetched?.ok) return;
    const deck = fetched.decks.find((d) => d.index === index);
    if (!deck) return;
    setSelectedDeck(index);
    const analysis = analyze(
      deck.deckText,
      record.trim(),
      picklogText,
      deckSectionLines(fetched, index),
      stats,
    );
    setResult(analysis);
    setResultStatsStamp(stats?.stamp ?? null);
    setReanalyzedNotice("");
    setJudgeResult(null);
    setJudgeError("");
    startJudge({ f: fetched, deckIndex: index, analysis, force: false });
  };

  // 統計が更新されたら、表示中の分析が更新前の統計由来であることを明示し、
  // 再分析の導線を出す。判定は自動で再生成しない（明示操作のときだけ）。
  const statsStale = result !== null && isStatsStale(resultStatsStamp, stats?.stamp ?? null);
  const reanalyze = () => {
    if (!fetched?.ok) return;
    const deck = fetched.decks.find((d) => d.index === selectedDeck);
    if (!deck) return;
    const analysis = analyze(
      deck.deckText,
      record.trim(),
      picklogText,
      deckSectionLines(fetched, selectedDeck),
      stats,
    );
    setResult(analysis);
    setResultStatsStamp(stats?.stamp ?? null);
    setJudgeResult(null);
    setJudgeError("");
    setReanalyzedNotice(
      "現在の統計で再分析しました。判定は自動で再生成していません。必要なら「現在の統計で判定する」を押してください（パケットが変わるため判定は1回再生成されます）。",
    );
  };

  return (
    <section className="pt-4">
      <h1 className="text-xl font-bold">デッキを分析する</h1>
      <p className="mt-1 text-sm text-[var(--dim)]">
        17LandsのURLを貼ると、サーバー側で取得して分析します。
      </p>

      <label htmlFor="draft-url-input" className="mt-5 block text-sm font-medium">
        17Lands URL（デッキ／イベント結果／ドラフト）
      </label>
      <p className="mt-1 text-xs text-[var(--dim)]">
        例：/deck/&lt;draft_id&gt;/2 や /details/&lt;draft_id&gt; 。取得は自分のドラフトのみ1セット、再入力はキャッシュ利用。番号指定がなければ最後に使用したデッキが主対象です。
      </p>
      <div className="mt-1 flex gap-2">
        <input
          {...FIELDS.fetchDraft.url}
          id="draft-url-input"
          value={draftUrl}
          onChange={(e) => setDraftUrl(e.target.value)}
          placeholder="https://www.17lands.com/deck/…/2"
          inputMode="url"
          className="min-w-0 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 text-base"
        />
        <button
          type="button"
          disabled={fetchDraft.isPending || !draftUrl.trim()}
          onClick={() => fetchDraft.mutate()}
          className="min-h-12 shrink-0 rounded-[var(--radius)] bg-[var(--accent)] px-4 py-3 text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
        >
          {fetchDraft.isPending ? "取得中…" : "取得して分析"}
        </button>
      </div>
      {fetchNotice && (
        <p role="status" className="mt-2 text-sm text-[var(--dim)]">
          {fetchNotice}
        </p>
      )}
      {fetchError && (
        <p role="alert" className="mt-2 rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]">
          {fetchError}
        </p>
      )}

      <StatsPanel />

      {fetched?.ok && (
        <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
          <p className="text-sm">
            <span className="font-bold">
              {fetched.format} {fetched.colors} {fetched.record}
            </span>
            {fetched.cached && <span className="ml-2 text-xs text-[var(--dim)]">キャッシュ利用</span>}
          </p>
          {fetched.provisional && (
            <p role="alert" className="mt-1 text-sm font-medium text-[var(--danger)]">
              イベント進行中のため、戦績は暫定です。
            </p>
          )}
          {fetched.decks.length > 1 ? (
            <>
              <h2 className="mt-3 text-sm font-bold">デッキ使用サマリー</h2>
              <ul className="mt-1 space-y-1 text-sm">
                {fetched.summaryLines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <h2 className="mt-3 text-sm font-bold">差分サマリー</h2>
              <ul className="mt-1 space-y-1 text-sm">
                {fetched.diffLines.map((line) => (
                  <li
                    key={line}
                    className={line.startsWith("大幅な組み直し") ? "font-medium text-[var(--danger)]" : ""}
                  >
                    {line}
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-sm font-medium">主対象デッキの切り替え（再取得しません）</p>
              <div className="mt-1 flex flex-wrap gap-2">
                {fetched.decks.map((d) => {
                  const u = fetched.usage.find((x) => x.index === d.index);
                  return (
                    <button
                      key={d.index}
                      type="button"
                      aria-pressed={selectedDeck === d.index}
                      onClick={() => switchDeck(d.index)}
                      className={`min-h-11 rounded-[var(--radius)] border px-3 py-2 text-sm font-bold ${
                        selectedDeck === d.index
                          ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                          : "border-[var(--border)] text-[var(--dim)]"
                      }`}
                    >
                      デッキ{d.index}
                      {u ? `（${u.wins}勝${u.losses}敗）` : ""}
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <p className="mt-1 text-sm text-[var(--dim)]">使用デッキは1件です。</p>
          )}
        </div>
      )}

      {result && (
        <div className="mt-6">
          {statsStale && (
            <div
              role="alert"
              className="mb-4 rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm"
            >
              <p>
                統計が更新されています。表示中の分析と判定は、更新前の統計を使った結果です。
              </p>
              <button
                type="button"
                onClick={reanalyze}
                className="mt-2 min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)]"
              >
                現在の統計で再分析する
              </button>
            </div>
          )}
          {reanalyzedNotice && (
            <p role="status" className="mb-4 text-sm text-[var(--dim)]">
              {reanalyzedNotice}
            </p>
          )}
          <AnalysisView analysis={result} />
          <div className="mt-6">
            <h2 className="text-base font-bold">判定文（自動）</h2>
            {judge.isPending && (
              <p role="status" className="mt-2 text-sm text-[var(--dim)]">
                判定中です。少しお待ちください…
              </p>
            )}
            {judgeError && (
              <div className="mt-2">
                <p role="alert" className="rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm text-[var(--danger)]">
                  {judgeError}
                </p>
                {fetched?.ok && (
                  <button
                    type="button"
                    disabled={judge.isPending}
                    onClick={() =>
                      startJudge({ f: fetched, deckIndex: selectedDeck, analysis: result, force: false })
                    }
                    className="mt-2 min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)] disabled:opacity-50"
                  >
                    判定を再試行
                  </button>
                )}
              </div>
            )}
            {!judgeResult && !judge.isPending && !judgeError && fetched?.ok && (
              <button
                type="button"
                onClick={() =>
                  startJudge({ f: fetched, deckIndex: selectedDeck, analysis: result, force: false })
                }
                className="mt-2 min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)]"
              >
                現在の統計で判定する
              </button>
            )}
            {judgeResult && (
              <div className="mt-2">
                <p className="text-xs text-[var(--dim)]">
                  {judgeResult.cached
                    ? "保存済みの判定です（再生成していません）。履歴にも保存されています。"
                    : "判定を生成し、履歴に保存しました。"}
                </p>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  {judgeResult.packet
                    ? `判定の根拠: ${packetSourceLine(judgeResult.packet)}`
                    : "判定パケット未保存（旧形式）のため、判定時点の統計は表示できません。"}
                </p>
                <h3 className="mt-3 text-sm font-bold">判定文（自動）</h3>
                <div className="mt-2">
                  <MarkdownView text={judgeResult.judgment} />
                </div>
                <h3 className="mt-4 text-sm font-bold">ピックレビュー（自動）</h3>
                <div className="mt-2">
                  <MarkdownView text={judgeResult.pickReview} />
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={onSaved}
                    className="min-h-11 rounded-[var(--radius)] border border-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--accent)]"
                  >
                    履歴で開く
                  </button>
                  {fetched?.ok && (
                    <button
                      type="button"
                      disabled={judge.isPending}
                      onClick={() =>
                        startJudge({ f: fetched, deckIndex: selectedDeck, analysis: result, force: true })
                      }
                      className="min-h-11 rounded-[var(--radius)] border border-[var(--border)] px-4 py-2 text-sm font-bold text-[var(--dim)] disabled:opacity-50"
                    >
                      再判定する
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
          <div className="mt-6 grid gap-3">
            <CopyPacketButton analysis={result} />
          </div>
        </div>
      )}
    </section>
  );
}

// 判定文・ピックレビュー文の共通表示。判定生成画面と履歴画面で同じ見た目にする。
function InlineText({ segments }: { segments: InlineSegment[] }) {
  return (
    <>
      {segments.map((s, i) =>
        s.bold ? (
          <strong key={i} className="font-bold">
            {s.text}
          </strong>
        ) : s.code ? (
          <code key={i} className="rounded bg-[var(--surface)] px-1 font-mono text-[0.85em]">
            {s.text}
          </code>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </>
  );
}

function MarkdownView({ text }: { text: string }) {
  const blocks = parseMarkdownBlocks(text);
  return (
    <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed">
      {blocks.map((b, i) => {
        if (b.type === "heading") {
          const cls =
            b.level === 1
              ? "mt-3 text-base font-bold first:mt-0"
              : b.level === 2
                ? "mt-3 text-sm font-bold first:mt-0"
                : "mt-2 text-sm font-semibold first:mt-0";
          return (
            <p key={i} className={cls}>
              <InlineText segments={b.segments} />
            </p>
          );
        }
        if (b.type === "paragraph") {
          return (
            <p key={i} className="mt-2 first:mt-0">
              <InlineText segments={b.segments} />
            </p>
          );
        }
        if (b.type === "list") {
          const items = b.items.map((item, j) => (
            <li key={j}>
              <InlineText segments={item} />
            </li>
          ));
          return b.ordered ? (
            <ol key={i} className="mt-2 list-decimal space-y-1 pl-5 first:mt-0">
              {items}
            </ol>
          ) : (
            <ul key={i} className="mt-2 list-disc space-y-1 pl-5 first:mt-0">
              {items}
            </ul>
          );
        }
        if (b.type === "table") {
          return (
            <div key={i} className="mt-2 overflow-x-auto first:mt-0">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr>
                    {b.header.map((cell, j) => (
                      <th key={j} className="border border-[var(--border)] px-2 py-1 font-bold">
                        <InlineText segments={cell} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((row, j) => (
                    <tr key={j}>
                      {row.map((cell, k) => (
                        <td key={k} className="border border-[var(--border)] px-2 py-1">
                          <InlineText segments={cell} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <blockquote
            key={i}
            className="mt-2 border-l-2 border-[var(--border)] pl-3 text-[var(--dim)] first:mt-0"
          >
            <InlineText segments={b.segments} />
          </blockquote>
        );
      })}
    </div>
  );
}

function CopyPacketButton({ analysis }: { analysis: Analysis }) {
  const [state, setState] = useState("");
  const packet = useMemo(() => buildPacket(analysis), [analysis]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(packet);
      setState(`コピーしました（${packet.length}文字）。チャットにてんこへ貼って判定文を依頼してください。`);
    } catch {
      setState("コピーできませんでした。下のパケット欄から手で選択してコピーしてください。");
    }
  };
  return (
    <div>
      <button
        type="button"
        onClick={() => void copy()}
        className="min-h-12 w-full rounded-[var(--radius)] bg-[var(--accent)] px-4 py-3 text-base font-bold text-[var(--on-accent)]"
      >
        判定パケットをコピー（{packet.length}文字）
      </button>
      {state && (
        <p role="status" className="mt-2 text-sm text-[var(--dim)]">
          {state}
        </p>
      )}
      <details className="mt-3">
        <summary className="min-h-9 cursor-pointer py-2 text-sm font-medium text-[var(--dim)]">
          判定パケットの中身を見る
        </summary>
        <textarea
          aria-label="判定パケット"
          readOnly
          value={packet}
          rows={16}
          className="mt-1 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-mono text-xs"
        />
      </details>
    </div>
  );
}

function MetricRow({
  label,
  value,
  median,
  suffix = "",
}: {
  label: string;
  value: number;
  median: number | undefined;
  suffix?: string;
}) {
  const diff = median === undefined ? null : value - median;
  return (
    <tr className="border-b border-[var(--border)] last:border-0">
      <th scope="row" className="py-2 pr-2 text-left font-normal">
        {label}
      </th>
      <td className="py-2 pr-2 text-right font-mono font-bold">
        {value}
        {suffix}
      </td>
      <td className="py-2 pr-2 text-right font-mono text-[var(--dim)]">
        {median === undefined ? "—" : `${median}${suffix}`}
      </td>
      <td
        className={`py-2 text-right font-mono font-bold ${
          diff === null || diff === 0
            ? "text-[var(--dim)]"
            : diff > 0
              ? "text-[var(--good)]"
              : "text-[var(--danger)]"
        }`}
      >
        {diff === null ? "—" : `${diff > 0 ? "+" : ""}${diff.toFixed(suffix ? 1 : 0)}`}
      </td>
    </tr>
  );
}

function CardList({ rows, pair, showInclusion }: { rows: CardRow[]; pair: string; showInclusion?: boolean }) {
  if (!rows.length) return <p className="text-sm text-[var(--dim)]">なし</p>;
  return (
    <ul className="divide-y divide-[var(--border)]">
      {rows.map((row, i) => (
        <li key={`${row.name}-${i}`} className="py-2">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-mono text-sm text-[var(--dim)]">{row.count}x</span>
            <span className="font-medium">{jaName(row.name)}</span>
            <span className="text-xs text-[var(--dim)]">({row.name})</span>
            <span className="font-mono text-xs text-[var(--dim)]">{row.info.cost}</span>
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-3 font-mono text-xs text-[var(--dim)]">
            <span>GIH {fmt1(row.info.gih * 100)}%</span>
            <span>
              {pair}GIH{" "}
              {row.archGih !== null
                ? `${fmt1(row.archGih * 100)}%${row.archGihSource === "static" ? "（静的）" : ""}`
                : "—"}
            </span>
            {showInclusion && <span>トロフィー採用率 {fmt0(row.inclusion * 100)}%</span>}
            <span>
              IIH {row.info.iih >= 0 ? "+" : ""}
              {fmt1(row.info.iih)}
            </span>
            {[...row.info.roles, ...row.info.synergy].length > 0 && (
              <span>{[...row.info.roles, ...row.info.synergy].join("+")}</span>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h2 className="mt-7 text-base font-bold">{children}</h2>;
}


function PickSection({ analysis: a }: { analysis: Analysis }) {
  const pk = a.pick;
  return (
    <>
      <SectionTitle>ピック考慮アドバイス（機械判定）</SectionTitle>
      {!pk ? (
        <p className="mt-2 text-sm text-[var(--dim)]">
          ピックログがありません。「レビュー作成」で17LandsのURLから取得すると、ピックを考慮した集計と旗立てが出ます。
        </p>
      ) : pk.total === 0 ? (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {pk.advice[0]}
        </p>
      ) : (
        <div className="mt-2">
          <p className="text-sm">
            パック内GIH1位{" "}
            <span className="font-mono font-bold">
              {pk.packTop}/{pk.comparable}回
            </span>
            ・自色（{a.pair || "色不明"}）内1位{" "}
            <span className="font-mono font-bold">
              {pk.inColorTop}/{pk.inColorComparable}回
            </span>
            ・旗<span className="font-mono font-bold">{pk.flags.length}件</span>
            <span className="ml-2 text-xs text-[var(--dim)]">
              （全{pk.total}ピック中、比較可能{pk.comparable}・自色内比較可能{pk.inColorComparable}）
            </span>
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed">
            {pk.advice.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>

          {pk.flags.length > 0 && (
            <table className="mt-3 w-full text-sm" aria-label="旗立ったピック表">
              <thead>
                <tr className="border-b border-[var(--border)] text-xs text-[var(--dim)]">
                  <th scope="col" className="py-1 pr-2 text-left font-normal whitespace-nowrap">ピック</th>
                  <th scope="col" className="py-1 pr-2 text-left font-normal">取ったカード→流したカード</th>
                  <th scope="col" className="py-1 pr-2 text-right font-normal whitespace-nowrap">取GIH</th>
                  <th scope="col" className="py-1 pr-2 text-right font-normal whitespace-nowrap">流GIH</th>
                  <th scope="col" className="py-1 text-right font-normal">差</th>
                </tr>
              </thead>
              <tbody>
                {pk.flags.map((f) => (
                  <tr key={f.label} className="border-b border-[var(--border)] last:border-0">
                    <td className="py-2 pr-2 align-top font-mono whitespace-nowrap">{f.label}</td>
                    <td className="py-2 pr-2 align-top">
                      <span className="font-medium">{jaName(f.taken)}</span>
                      <span className="text-xs text-[var(--dim)]">({f.taken})</span>
                      <span aria-hidden="true"> → </span>
                      <span className="font-medium">{jaName(f.passed)}</span>
                      <span className="text-xs text-[var(--dim)]">({f.passed})</span>
                    </td>
                    <td className="py-2 pr-2 text-right align-top font-mono">{fmt1(f.takenGih * 100)}</td>
                    <td className="py-2 pr-2 text-right align-top font-mono">{fmt1(f.passedGih * 100)}</td>
                    <td className="py-2 text-right align-top font-mono font-bold text-[var(--danger)]">
                      +{fmt1(f.diff * 100)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h3 className="mt-4 text-sm font-bold">
            流した自色除去（環境平均GIH{fmt1(a.formatMeanGih * 100)}%以上）
          </h3>
          <p className="mt-1 text-sm text-[var(--dim)]">
            提示 {pk.removalOfferScenes}場面（取った{pk.removalTakenScenes}・流した{pk.passedOwnRemovalScenes}）
          </p>
          {pk.passedOwnRemoval.length ? (
            <ul className="mt-1 space-y-1 text-sm">
              {pk.passedOwnRemoval.map((x) => (
                <li key={`${x.label}-${x.name}`}>
                  <span className="font-mono text-[var(--dim)]">{x.label}</span>{" "}
                  <span className="font-medium">{jaName(x.name)}</span>
                  <span className="text-xs text-[var(--dim)]">({x.name})</span>{" "}
                  <span className="font-mono">GIH{fmt1(x.gih * 100)}</span>
                  <span className="text-[var(--dim)]"> ← 取 {jaName(x.taken)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-sm text-[var(--dim)]">なし</p>
          )}
          <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
            これはGIHと役割タグによる機械判定の一次選別です。色の流れやシナジーを含めた最終判断は、てんこの判定文・ピックレビュー文に委ねてください。
          </p>
        </div>
      )}
    </>
  );
}

export function AnalysisView({ analysis: a }: { analysis: Analysis }) {
  const t = a.template;
  const maxCurve = Math.max(1, ...a.curve.map(([, v]) => v));
  const landLabel = Object.entries(a.landNames)
    .map(([k, v]) => `${BASIC_JA[k] ?? jaName(k)}${v}`)
    .join("・");
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span className="text-2xl font-bold">
          {a.displayPair || "色不明"}
          {a.displayPair && (
            <span className="ml-2 text-base font-medium text-[var(--dim)]">
              {a.displayPair
                .toUpperCase()
                .split("")
                .map((c) => COLOR_JA[c] ?? c)
                .join("")}
            </span>
          )}
        </span>
        {a.record && <span className="text-lg font-medium">{a.record}</span>}
        <span className="text-sm text-[var(--dim)]">
          呪文{a.spells}・土地{a.lands}
          {landLabel && `（${landLabel}）`}
        </span>
      </div>
      <p className="mt-1 text-xs text-[var(--dim)]">
        {a.statsSourceLine || `${DATASET} カタログ${CATALOG}`}
        {a.archetypeWr !== undefined && ` / ${a.pair}勝率${fmt1(a.archetypeWr * 100)}%`}
        {t && ` / トロフィー${t.n}デッキ中央値と比較`}
      </p>

      <p className="mt-1 text-sm">
        マナ源（土地のproduced_mana込み）:{" "}
        {["W", "U", "B", "R", "G", "C"]
          .filter((c) => (a.manaSources[c] ?? 0) > 0 || (a.manaPips[c] ?? 0) > 0)
          .map((c) => `${c}源${a.manaSources[c] ?? 0}/ピップ${fmt1(a.manaPips[c] ?? 0)}`)
          .join(" ") || "なし"}
        {manaAltStr(a.manaAltPips) && ` 代替ピップ ${manaAltStr(a.manaAltPips)}`}
      </p>

      {a.missing.length > 0 && (
        <p
          role="alert"
          className="mt-4 rounded-[var(--radius)] border-2 border-[var(--danger)] px-3 py-2 text-sm font-bold text-[var(--danger)]"
        >
          照合不可のカードがあります（{a.missingCount}枚）: {a.missing.join("、")}
          。初手確率は算出不可で、他の指標も照合済み{a.deckSize}枚（宣言{a.declaredSize}
          枚）に対する部分値です。カード名の表記を確認してください（三点リーダ「...」と「. . .」の表記ゆれは自動で正規化します）。
        </p>
      )}

      {a.flags.length > 0 ? (
        <ul aria-label="フラグ一覧" className="mt-4 space-y-2">
          {a.flags.map((f) => (
            <li
              key={f}
              className="rounded-[var(--radius)] border border-[var(--danger)] px-3 py-2 text-sm font-medium text-[var(--danger)]"
            >
              {f}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-sm font-medium text-[var(--good)]">フラグなし</p>
      )}

      <SectionTitle>指標（トロフィー中央値との差分）</SectionTitle>
      <table className="mt-2 w-full text-sm" aria-label="指標表">
        <thead>
          <tr className="border-b border-[var(--border)] text-xs text-[var(--dim)]">
            <th scope="col" className="py-1 pr-2 text-left font-normal">
              指標
            </th>
            <th scope="col" className="py-1 pr-2 text-right font-normal">
              自デッキ
            </th>
            <th scope="col" className="py-1 pr-2 text-right font-normal">
              中央値
            </th>
            <th scope="col" className="py-1 text-right font-normal">
              差
            </th>
          </tr>
        </thead>
        <tbody>
          <MetricRow label="クリーチャー" value={a.creatures} median={t?.creatures} />
          <MetricRow label="除去（条件付き・バイト含む）" value={a.removal} median={t?.removal} />
          <MetricRow label="トリック" value={a.tricks} median={t?.tricks} />
          <MetricRow label="自クリーチャー依存呪文" value={a.dependent} median={t?.dependent} />
          <MetricRow label="2マナ生物" value={a.twoDrop} median={t?.two_drop_creatures} />
          <MetricRow label="序盤生物（3マナ以下）" value={a.earlyCreatures} median={t?.early_creatures} />
          <MetricRow label="回避能力" value={a.evasion} median={t?.evasion} />
          <MetricRow label="パワー3以上の序盤生物" value={a.earlyPowerGe3} median={t?.early_power_ge3} />
          <MetricRow
            label="平均GIH"
            value={Math.round(a.avgGih * 1000) / 10}
            median={t ? Math.round(t.avg_gih * 1000) / 10 : undefined}
            suffix="%"
          />
        </tbody>
      </table>
      <p className="mt-2 text-sm">
        初手に2マナ生物がある確率{" "}
        {a.pOpen === null ? (
          <span className="font-bold text-[var(--danger)]">照合不可のため算出不可</span>
        ) : (
          <span className="font-mono text-base font-bold">{fmt1(a.pOpen * 100)}%</span>
        )}
        <span className="ml-2 text-xs text-[var(--dim)]">
          環境平均GIH {fmt1(a.formatMeanGih * 100)}%
        </span>
      </p>
      {a.synergy.length > 0 && (
        <p className="mt-1 text-sm text-[var(--dim)]">
          シナジー: {a.synergy.map(([k, v]) => `${k} ${v}`).join("、")}
        </p>
      )}
      {a.signposts.length > 0 && (
        <p className="mt-1 text-sm text-[var(--dim)]">
          サインポスト: {a.signposts.join("、")}（保有: {a.haveSignposts.join("、") || "なし"}）
        </p>
      )}

      <PickSection analysis={a} />

      <SectionTitle>マナカーブ</SectionTitle>
      <div className="mt-2 space-y-1" aria-label="カーブ図">
        {a.curve.map(([cmc, n]) => (
          <div key={cmc} className="flex items-center gap-2 text-sm">
            <span className="w-10 shrink-0 font-mono text-[var(--dim)]">{cmc}マナ</span>
            <div
              className="h-4 rounded-sm bg-[var(--accent)]"
              style={{ width: `${Math.max(4, (n / maxCurve) * 70)}%` }}
            />
            <span className="font-mono font-bold">{n}</span>
          </div>
        ))}
      </div>

      <SectionTitle>カード（GIH昇順）</SectionTitle>
      <CardList rows={a.rows} pair={a.pair} showInclusion />

      <SectionTitle>トロフィー定番・未保有（トロフィー採用率40%以上）</SectionTitle>
      {a.staples.length ? (
        <ul className="divide-y divide-[var(--border)]">
          {a.staples.map((s) => (
            <li key={s.name} className="flex flex-wrap items-baseline gap-x-2 py-2 text-sm">
              <span className="font-medium">{dispName(s.name)}</span>
              <span className="font-mono text-xs text-[var(--dim)]">{s.info.cost}</span>
              <span className="font-mono text-xs">トロフィー採用率{fmt0(s.rate * 100)}%</span>
              {s.info.roles.length > 0 && (
                <span className="font-mono text-xs text-[var(--dim)]">{s.info.roles.join("+")}</span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-[var(--dim)]">なし</p>
      )}

      <SectionTitle>サイドボード候補（同色、GIH降順 上位6）</SectionTitle>
      <CardList rows={a.sideCandidates} pair={a.pair} />

      <SectionTitle>スプラッシュ除去候補</SectionTitle>
      <CardList rows={a.splashCandidates} pair={a.pair} />

      <SectionTitle>環境の除去（自色の上位）</SectionTitle>
      <ul className="mt-2 space-y-1 text-sm">
        {a.premiumRemoval.map(({ color, items }) => (
          <li key={color}>
            <span className="font-bold">{COLOR_JA[color] ?? color}:</span>{" "}
            {items.map((x) => `${jaName(x.name)} ${fmt1(x.gih * 100)}`).join("、")}
          </li>
        ))}
      </ul>
    </div>
  );
}

function useReviews() {
  return useQuery({ queryKey: ["reviews"], queryFn: () => api.listReviews({}) });
}

function HistoryTab({ onOpen }: { onOpen: (id: number) => void }) {
  const reviews = useReviews();
  if (reviews.isPending) return <p className="pt-6 text-sm text-[var(--dim)]">読み込み中…</p>;
  if (reviews.error)
    return (
      <p role="alert" className="pt-6 text-sm text-[var(--danger)]">
        履歴を読み込めませんでした。
      </p>
    );
  const list = reviews.data?.reviews ?? [];
  return (
    <section className="pt-4">
      <h1 className="text-xl font-bold">レビュー履歴</h1>
      <p className="mt-1 text-sm text-[var(--dim)]">
        一覧の平均GIH・フラグは現在の統計による再分析です。保存済み判定とその根拠（判定時点のパケット）は詳細で確認できます。
      </p>
      {list.length === 0 && (
        <p className="mt-4 text-sm text-[var(--dim)]">
          まだ保存されたレビューがありません。「レビュー作成」から分析して保存してください。
        </p>
      )}
      <ul className="mt-4 space-y-3">
        {list.map((r) => (
          <HistoryItem key={r.id} review={r} onOpen={() => onOpen(r.id)} />
        ))}
      </ul>
    </section>
  );
}

function HistoryItem({ review, onOpen }: { review: Review; onOpen: () => void }) {
  const stats = useStatsOverlay();
  const a = useMemo(
    () => analyze(review.deckText, review.record, review.picklogText, [], stats),
    [review.deckText, review.record, review.picklogText, stats],
  );
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${review.reviewDate} ${a.displayPair} ${review.record} の詳細を開く`}
        className="w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-left"
      >
        <div className="flex flex-wrap items-baseline gap-x-3">
          <span className="font-mono text-sm text-[var(--dim)]">{review.reviewDate}</span>
          <span className="text-lg font-bold">{a.displayPair}</span>
          {review.record && <span className="font-medium">{review.record}</span>}
          <span className="font-mono text-sm">平均GIH {fmt1(a.avgGih * 100)}%</span>
        </div>
        <p className="mt-1 text-sm text-[var(--dim)]">
          {a.flags.length
            ? a.flags.map((f) => f.split(":")[0]).join(" / ")
            : "フラグなし"}
          {review.deckSummary ? `・主対象デッキ${review.deckIndex}` : ""}
          {review.judgment ? "・判定文あり" : ""}
          {review.picklogText ? "・ピックログあり" : ""}
          {review.pickReview ? "・ピックレビュー文あり" : ""}
        </p>
      </button>
    </li>
  );
}

function DetailTab({ id, onBack }: { id: number; onBack: () => void }) {
  const queryClient = useQueryClient();
  const stats = useStatsOverlay();
  const reviews = useReviews();
  const review = reviews.data?.reviews.find((r) => r.id === id);
  const [judgment, setJudgment] = useState<string | null>(null);
  const [pickReview, setPickReview] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const saveJudgment = useMutation({
    mutationFn: (text: string) => api.saveJudgment({ id, judgment: text }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["reviews"] });
      setNotice("判定文を保存しました。");
    },
    onError: (e) =>
      setNotice(`保存できませんでした: ${e instanceof Error ? e.message : String(e)}`),
  });
  const savePickReview = useMutation({
    mutationFn: (text: string) => api.savePickReview({ id, pickReview: text }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["reviews"] });
      setNotice("ピックレビュー文を保存しました。");
    },
    onError: (e) =>
      setNotice(`保存できませんでした: ${e instanceof Error ? e.message : String(e)}`),
  });
  const deleteReview = useMutation({
    mutationFn: () => api.deleteReview({ id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["reviews"] });
      onBack();
    },
    onError: (e) =>
      setNotice(`削除できませんでした: ${e instanceof Error ? e.message : String(e)}`),
  });

  const analysis = useMemo(
    () =>
      review
        ? analyze(
            review.deckText,
            review.record,
            review.picklogText,
            [
              ...(review.deckSummary
                ? [
                    `主対象: デッキ${review.deckIndex}`,
                    ...review.deckSummary.split("\n").filter(Boolean),
                    ...review.diffSummary.split("\n").filter(Boolean),
                  ]
                : []),
            ],
            stats,
          )
        : null,
    [review, stats],
  );

  if (reviews.isPending) return <p className="pt-6 text-sm text-[var(--dim)]">読み込み中…</p>;
  if (!review || !analysis)
    return (
      <section className="pt-4">
        <button type="button" onClick={onBack} className="min-h-11 py-2 text-sm font-medium text-[var(--accent)]">
          ← 履歴に戻る
        </button>
        <p className="mt-2 text-sm text-[var(--dim)]">このレビューは見つかりませんでした。</p>
      </section>
    );

  const judgmentValue = judgment ?? review.judgment;
  const pickReviewValue = pickReview ?? review.pickReview;

  return (
    <section className="pt-4">
      <button
        type="button"
        onClick={onBack}
        className="min-h-11 py-2 text-sm font-medium text-[var(--accent)]"
      >
        ← 履歴に戻る
      </button>
      <p className="font-mono text-sm text-[var(--dim)]">{review.reviewDate}</p>
      {review.deckSummary && (
        <div className="mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
          <h2 className="text-sm font-bold">デッキ使用サマリー（主対象: デッキ{review.deckIndex}）</h2>
          <ul className="mt-1 space-y-1 text-sm">
            {review.deckSummary.split("\n").filter(Boolean).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {review.diffSummary && (
            <>
              <h2 className="mt-3 text-sm font-bold">差分サマリー</h2>
              <ul className="mt-1 space-y-1 text-sm">
                {review.diffSummary.split("\n").filter(Boolean).map((line) => (
                  <li
                    key={line}
                    className={line.startsWith("大幅な組み直し") ? "font-medium text-[var(--danger)]" : ""}
                  >
                    {line}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      <div className="mt-4">
        <h2 className="text-base font-bold">現在の統計による再分析</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          以下は現在の統計で計算し直した分析です。下の保存済み判定とは別のもので、判定時点の数値とは異なる場合があります。
        </p>
        <AnalysisView analysis={analysis} />
      </div>
      <div className="mt-6">
        <CopyPacketButton analysis={analysis} />
      </div>

      <SectionTitle>判定文（保存済み）</SectionTitle>
      {review.judgment &&
        (review.judgmentPacket ? (
          <>
            <p className="mt-1 text-xs text-[var(--dim)]">
              判定の根拠: {packetSourceLine(review.judgmentPacket)}
            </p>
            <details className="mt-2">
              <summary className="min-h-9 cursor-pointer py-2 text-sm font-medium text-[var(--dim)]">
                判定時点のパケットを見る（当時の根拠）
              </summary>
              <pre className="mt-1 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-mono text-xs whitespace-pre-wrap">
                {review.judgmentPacket}
              </pre>
            </details>
          </>
        ) : (
          <p className="mt-1 text-xs text-[var(--dim)]">
            判定パケット未保存（旧形式）のため、判定時点の統計は再現できません。
          </p>
        ))}
      {review.judgment ? (
        <div className="mt-2">
          <MarkdownView text={review.judgment} />
        </div>
      ) : (
        <p className="mt-1 text-sm text-[var(--dim)]">判定文はまだありません。</p>
      )}
      <details className="mt-2">
        <summary className="min-h-9 cursor-pointer py-2 text-sm font-medium text-[var(--dim)]">
          判定文の原文を編集する（チャットで書いた判定文の貼り付け保存）
        </summary>
        <textarea
          {...FIELDS.saveJudgment.judgment}
          aria-label="判定文"
          value={judgmentValue}
          onChange={(e) => setJudgment(e.target.value)}
          rows={10}
          placeholder="判定文をここに貼ってください"
          className="mt-2 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed"
        />
        <button
          type="button"
          disabled={saveJudgment.isPending}
          onClick={() => saveJudgment.mutate(judgmentValue)}
          className="mt-3 min-h-12 w-full rounded-[var(--radius)] bg-[var(--accent)] px-4 py-3 text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
        >
          {saveJudgment.isPending ? "保存中…" : "判定文を保存"}
        </button>
      </details>
      <SectionTitle>ピックレビュー文</SectionTitle>
      {review.pickReview ? (
        <div className="mt-2">
          <MarkdownView text={review.pickReview} />
        </div>
      ) : (
        <p className="mt-1 text-sm text-[var(--dim)]">ピックレビュー文はまだありません。</p>
      )}
      <details className="mt-2">
        <summary className="min-h-9 cursor-pointer py-2 text-sm font-medium text-[var(--dim)]">
          ピックレビュー文の原文を編集する（チャットで書いた文の貼り付け保存）
        </summary>
        <p className="mt-1 text-sm text-[var(--dim)]">
          上のピック考慮アドバイスは機械判定の一次選別で、最終判断はこちらに残ります。
        </p>
        <textarea
          {...FIELDS.savePickReview.pickReview}
          aria-label="ピックレビュー文"
          value={pickReviewValue}
          onChange={(e) => setPickReview(e.target.value)}
          rows={10}
          placeholder="ピックレビュー文をここに貼ってください"
          className="mt-2 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed"
        />
        <button
          type="button"
          disabled={savePickReview.isPending}
          onClick={() => savePickReview.mutate(pickReviewValue)}
          className="mt-3 min-h-12 w-full rounded-[var(--radius)] bg-[var(--accent)] px-4 py-3 text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
        >
          {savePickReview.isPending ? "保存中…" : "ピックレビュー文を保存"}
        </button>
      </details>
      {notice && (
        <p role="status" className="mt-2 text-sm text-[var(--dim)]">
          {notice}
        </p>
      )}

      {review.pickFlags && (
        <details className="mt-6">
          <summary className="min-h-9 cursor-pointer py-2 text-sm font-medium text-[var(--dim)]">
            保存時のピック旗立て結果を見る
          </summary>
          <pre className="mt-1 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-mono text-xs whitespace-pre-wrap">
            {review.pickFlags}
          </pre>
        </details>
      )}
      {review.picklogText && (
        <details className="mt-2">
          <summary className="min-h-9 cursor-pointer py-2 text-sm font-medium text-[var(--dim)]">
            元のピックログを見る
          </summary>
          <pre className="mt-1 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-mono text-xs whitespace-pre-wrap">
            {review.picklogText}
          </pre>
        </details>
      )}

      <details className="mt-6">
        <summary className="min-h-9 cursor-pointer py-2 text-sm font-medium text-[var(--dim)]">
          元のデッキリストを見る
        </summary>
        <pre className="mt-1 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3 font-mono text-xs">
          {review.deckText}
        </pre>
      </details>

      <div className="mt-8 border-t border-[var(--border)] pt-4">
        {confirmDelete ? (
          <div className="grid gap-3">
            <p className="text-sm font-medium">このレビューを削除しますか？</p>
            <button
              type="button"
              disabled={deleteReview.isPending}
              onClick={() => deleteReview.mutate()}
              className="min-h-12 rounded-[var(--radius)] bg-[var(--danger)] px-4 py-3 text-base font-bold text-white disabled:opacity-50"
            >
              削除する
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="min-h-12 rounded-[var(--radius)] border border-[var(--border)] px-4 py-3 text-base font-medium"
            >
              やめる
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className="min-h-11 py-2 text-sm font-medium text-[var(--danger)]"
          >
            このレビューを削除
          </button>
        )}
      </div>
    </section>
  );
}

function HelpTab() {
  return (
    <section className="pt-4 text-sm leading-relaxed">
      <h1 className="text-xl font-bold">使い方</h1>
      <ol className="mt-4 list-decimal space-y-2 pl-5">
        <li>
          試合後、「レビュー作成」に17LandsのURL（デッキ／イベント結果／ドラフトのいずれか、またはdraft_id単体）を貼って「取得して分析」を押します。スペースのサーバー側でイベント結果・使用デッキ全件・ピックログを取得し、戦績と形式・色も自動で入ります。取得は貼った自分のドラフトのみ、ドラフトごとに1セットで、同じURLの再入力ではキャッシュを使い再取得しません（キャッシュ利用時はその旨を表示します）。
        </li>
        <li>
          イベント中にデッキを組み直して複数デッキを使った場合、主対象は最後に使用したデッキ（最終試合の未サイドボード構成）です。デッキURLで番号を指定するとそのデッキを主対象にします。デッキごとの使用サマリー（試合数と勝敗）と、連続するデッキ間の差分サマリー（out／in）を別区画で表示し、主対象はボタンで切り替えられます（切り替えはキャッシュ済みデータからの再計算で、再取得しません）。入れ替え6枚以上または主色が変わる大幅な組み直しにはフラグが立ちます。単一デッキの場合はサマリーを省略します。イベント進行中は戦績が暫定であることを明記します。
        </li>
        <li>
          取得に失敗した場合（403・429・その他のエラー）は自動リトライせず、ステータスと時刻を表示します。時間を置いて再試行してください。不正なURL・IDの場合は、対応するURL形式の例（/deck/&lt;draft_id&gt;/2、/details/&lt;draft_id&gt;、/draft/&lt;draft_id&gt;/1/1、またはdraft_id単体）が表示されます。
        </li>
        <li>分析結果には、トロフィーデッキ中央値との差分、フラグ、カーブ、カード表が出ます。照合不可のカード名は目立つ形で警告します（三点リーダ「...」と「. . .」の表記ゆれは自動で正規化します）。</li>
        <li>「判定パケットをコピー」で小さなテキストをコピーし、チャットにてんこへ貼って判定文を依頼します。複数デッキの場合はパケットに「デッキ使用」節（使用サマリー・差分・大幅組み直しフラグ）が入ります（全体5,000文字以内）。</li>
        <li>「履歴に保存」しておくと、後から詳細を開いて、てんこの判定文・ピックレビュー文を貼って残せます。主対象のdeck_index、使用サマリー、差分サマリーも一緒に保存されます。</li>
        <li>
          ピックログがあると、パック内・自色内GIH1位の回数、流した自色除去、旗立ったピック（流した除去が+3pp以上／流した最上位が+5pp以上、最大8件）と、規則ベースのアドバイス文が出ます。判定パケットにもピックセクションが入ります。
        </li>
        <li>
          旗立てはGIHと役割タグによる機械判定の一次選別です。色の流れやシナジーを含めた最終判断は、てんこの判定文・ピックレビュー文に委ねてください。
        </li>
      </ol>

      <SectionTitle>データの出所</SectionTitle>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>指標の比較データは17Lands Public Datasets（CC BY 4.0）から事前計算した埋め込みデータです。URL取得時のみ、貼ったドラフトのイベント結果・デッキ・ピックログを17Landsからサーバー側で取得し、draft_id単位でキャッシュします。アカウント系IDと試合内詳細は保存・表示・パケットに入れません。</li>
        <li>
          データセット {DATASET}、カタログ{CATALOG}、200,779試合。TRK 341カード分。
        </li>
        <li>比較相手は色ペアごとの7勝トロフィーデッキ中央値と、トロフィー採用率です。</li>
        <li>日本語カード名はScryfallの日本語印刷名に対応付けたものです。</li>
        <li>
          カードの役割タグ（除去・トリック・ドロー・ランプ等）はScryfall
          Taggerのoracleタグを主とし、条件付き除去やバイト、土地落下の誘発源などはオラクルテキストの判定で補っています。
        </li>
      </ul>

      <SectionTitle>限界</SectionTitle>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>GIHは人間ドラフトのデータなので、クイックドラフトのボット環境とは少しずれます。</li>
        <li>トロフィー採用率は「カードの強さ×入手しやすさ」の合成です。コモンは自然と高くなります。</li>
        <li>トロフィーは勝者だけの標本です。「採用率が低い＝弱い」ではなく「勝ちデッキでは選ばれていない」と読んでください。</li>
        <li>
          役割タグはTagger併用でも分類の境界で判断が分かれます。除去の条件付き判定や「自クリーチャー依存」の数え方は、このツールの定義として読んでください。
        </li>
      </ul>
    </section>
  );
}
