// stats.ts — 17Lands統計（カード評価・アーキタイプ別勝率・環境速度）の取得とキャッシュ。
//
// 方針（Issue #30、2026-12-24決定）:
// - 取得は明示操作（fetchStatsアクション）のときだけ。判定時は取得しない
// - クールダウン24時間、リクエスト間隔6秒、User-Agentで素性を名乗る
// - 成功した項目だけキャッシュを更新し、失敗した項目は前回分を保持する
// - 403・429では残りの取得を打ち切り、自動リトライしない
// - 検証を通らない応答ではキャッシュを上書きしない
// - 対象はTRK / PremierDraft / ALL_TIME のみ
import { and, eq } from "drizzle-orm";
import type { Ctx } from "@hatch/space-sdk";
import * as schema from "./schema";

export const STATS_USER_AGENT =
  "MTGDeckReviewSpace/1.0 (personal deck review tool; https://github.com/tentenNT/mtg-deck-review-space)";
export const STATS_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const STATS_REQUEST_INTERVAL_MS = 6 * 1000;
// 1リクエストのHTTPタイムアウト。取得全体の最大所要時間は
// 13リクエスト×30秒＋12回×6秒間隔＝462秒（7分42秒）で、
// 下のclaim TTL（15分）内に必ず収まる。通信が長引いても元の取得処理が
// 動いている間に別実行がclaimを引き継ぐことはない。
export const STATS_HTTP_TIMEOUT_MS = 30 * 1000;
// 取得全体の主張が古くなったとみなす時間。最大所要時間（462秒）を
// 大きく上回る値にし、取得側が落ちた場合だけ引き継ぐ。
export const STATS_CLAIM_TTL_MS = 15 * 60 * 1000;

const CLAIM_KEY = "__claim__";
const ARCHETYPES = ["WU", "UB", "BR", "RG", "WG", "WB", "UR", "BG", "WR", "UG"] as const;

export type StatsItemDef = {
  key: string;
  label: string;
  path: string;
  kind: "card" | "color" | "speed";
};

export const STATS_ITEMS: StatsItemDef[] = [
  {
    key: "card_all",
    label: "カード評価（全体）",
    path: "/api/card_data?expansion=TRK&event_type=PremierDraft&time_period=ALL_TIME",
    kind: "card",
  },
  ...ARCHETYPES.map(
    (pair): StatsItemDef => ({
      key: `card_${pair}`,
      label: `カード評価（${pair}）`,
      path: `/api/card_data?expansion=TRK&event_type=PremierDraft&time_period=ALL_TIME&colors=${pair}`,
      kind: "card",
    }),
  ),
  {
    key: "color_ratings",
    label: "アーキタイプ別勝率",
    path: "/color_ratings/data?expansion=TRK&event_type=PremierDraft&time_period=ALL_TIME",
    kind: "color",
  },
  {
    key: "play_draw",
    label: "環境速度",
    path: "/data/play_draw",
    kind: "speed",
  },
];

// 取得全体の最大所要時間（全リクエストがタイムアウトした場合）。
// STATS_CLAIM_TTL_MS 未満であることが単一実行の前提。
export const STATS_MAX_FETCH_MS =
  STATS_ITEMS.length * STATS_HTTP_TIMEOUT_MS +
  (STATS_ITEMS.length - 1) * STATS_REQUEST_INTERVAL_MS;

export class StatsFetchError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type StatsDeps = {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  fetchJson: (path: string) => Promise<unknown>;
};

// タイムアウト付きのfetchJsonを作る。fetchImpl/timeoutMsはテスト注入用。
export function createStatsFetchJson(
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = STATS_HTTP_TIMEOUT_MS,
): (path: string) => Promise<unknown> {
  return async (path: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchImpl(`https://www.17lands.com${path}`, {
        headers: { Accept: "application/json", "User-Agent": STATS_USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
        throw new StatsFetchError(0, `HTTPタイムアウト（${timeoutMs / 1000}秒）`);
      }
      throw new StatsFetchError(0, e instanceof Error ? e.message : String(e));
    }
    if (!res.ok) throw new StatsFetchError(res.status, `HTTP ${res.status}`);
    try {
      return (await res.json()) as unknown;
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
        throw new StatsFetchError(0, `HTTPタイムアウト（${timeoutMs / 1000}秒）`);
      }
      throw new StatsFetchError(res.status, "JSONとして読めない応答でした");
    }
  };
}

export const defaultStatsDeps: StatsDeps = {
  now: () => new Date(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  fetchJson: createStatsFetchJson(),
};

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

// 応答を検証し、保存するJSON本文を返す。検証を通らなければ例外を投げ、
// 呼び出し側はキャッシュを上書きしない。
export function validateStatsPayload(item: StatsItemDef, payload: unknown): string {
  if (item.kind === "card") {
    // {copyright, notes, data:[...]} 形式。dataだけを保存する。
    const data = asRecord(payload).data;
    if (!Array.isArray(data) || data.length < 50) {
      throw new StatsFetchError(0, `カード評価の件数が不足しています（${Array.isArray(data) ? data.length : 0}件）`);
    }
    for (const row of data) {
      const r = asRecord(row);
      if (typeof r.name !== "string" || r.name.trim() === "") {
        throw new StatsFetchError(0, "カード評価に名前の無いレコードがあります");
      }
      // GIH WRはフィールド自体が必須。サンプル不足のnullは許容するが、
      // 欠落・文字列・NaNはAPI仕様の変化として拒否する。
      if (!("ever_drawn_win_rate" in r)) {
        throw new StatsFetchError(0, "カード評価にGIH WRフィールドの無いレコードがあります");
      }
      const gih = r.ever_drawn_win_rate;
      if (gih !== null && !isFiniteNumber(gih)) {
        throw new StatsFetchError(0, "カード評価のGIH WRが数値ではありません");
      }
    }
    return JSON.stringify(data);
  }
  if (item.kind === "color") {
    // /color_ratings/data は配列（summary行＋個別行）。
    // - summary行（is_summary）: short_nameが数値の場合があるため識別子検証の
    //   対象外とし、wins/gamesの妥当性だけを見る。集計の二重計上を避けるため
    //   アーキタイプ判定には使わない
    // - 個別行: short_nameは色識別子（"W"単色、"WU"2色、"WU+"スプラッシュ、
    //   "WUB"3色以上）。単色・3色以上・スプラッシュ行は環境の全体像として
    //   保存するが、必須とするのは2色10アーキタイプが各1件識別できること
    // - 個別行のshort_name重複・必須アーキタイプの欠落は、API仕様の変化や
    //   取得の取り違えとして拒否する
    if (!Array.isArray(payload) || payload.length < ARCHETYPES.length) {
      throw new StatsFetchError(0, `アーキタイプ別勝率の件数が不足しています（${Array.isArray(payload) ? payload.length : 0}件）`);
    }
    const seen = new Set<string>();
    for (const row of payload) {
      const r = asRecord(row);
      if (
        !isFiniteNumber(r.wins) || !isFiniteNumber(r.games) ||
        r.wins < 0 || r.games < 0 || r.wins > r.games
      ) {
        throw new StatsFetchError(0, "アーキタイプ別勝率に不正なwins/gamesのレコードがあります");
      }
      if (r.is_summary) continue;
      const name = r.short_name;
      if (
        typeof name !== "string" ||
        !/^[WUBRG]+\+?$/.test(name) ||
        new Set(name.replace("+", "")).size !== name.replace("+", "").length
      ) {
        throw new StatsFetchError(0, "アーキタイプ別勝率にshort_nameの無い、または不正なレコードがあります");
      }
      if (seen.has(name)) {
        throw new StatsFetchError(0, `アーキタイプ別勝率にshort_nameの重複があります（${name}）`);
      }
      seen.add(name);
    }
    const missing = ARCHETYPES.filter((pair) => !seen.has(pair));
    if (missing.length > 0) {
      throw new StatsFetchError(0, `アーキタイプ別勝率に必須アーキタイプが欠落しています（${missing.join(",")}）`);
    }
    return JSON.stringify(payload);
  }
  // 環境速度: {data:[...], current_expansion, expansions, format_order}
  const data = asRecord(payload).data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new StatsFetchError(0, "環境速度のデータが空です");
  }
  const trk = data
    .map(asRecord)
    .find((r) => r.expansion === "TRK" && r.event_type === "PremierDraft");
  if (!trk || !isFiniteNumber(trk.average_game_length) || !isFiniteNumber(trk.sample_size)) {
    throw new StatsFetchError(0, "環境速度にTRK PremierDraftのレコードがありません");
  }
  return JSON.stringify(payload);
}

type StatsRow = typeof schema.statsCache.$inferSelect;

async function readAllRows(ctx: Ctx): Promise<Map<string, StatsRow>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.statsCache);
  return new Map(rows.map((r) => [r.key, r]));
}

export type StatsItemStatus = {
  key: string;
  label: string;
  state: string; // 'ok' | 'error' | 'unfetched'
  fetchedAt: string; // ISO文字列。未取得は ''
  attemptedAt: string;
  error: string;
};

export type StatsStatus = {
  items: StatsItemStatus[];
  fetching: boolean;
  canFetch: boolean;
  nextAvailableAt: string; // ISO文字列。取得可能なら ''
  lastAttemptAt: string;
};

// claim行から取得可否を判定する共通ロジック。状態表示（statusFromRows）と
// 実際の開始判定（tryClaimStatsFetch）で同じ結果になるよう一本化する。
// - fetchingかつTTL内: 実行中。開始不可
// - fetchingかつTTL超（stale）: 取得側が落ちたとみなし、24時間クールダウンを
//   無視して引き継げる。開始可
// - それ以外: 直近の取得開始から24時間経過していれば開始可
function claimAvailability(
  claim: StatsRow | undefined,
  now: Date,
): { fetching: boolean; staleFetching: boolean; canFetch: boolean; nextAvailableMs: number } {
  if (!claim) {
    return { fetching: false, staleFetching: false, canFetch: true, nextAvailableMs: 0 };
  }
  const ageMs = now.getTime() - claim.attemptedAt.getTime();
  const fetching = claim.state === "fetching" && ageMs <= STATS_CLAIM_TTL_MS;
  const staleFetching = claim.state === "fetching" && ageMs > STATS_CLAIM_TTL_MS;
  const nextAvailableMs = staleFetching
    ? 0
    : claim.attemptedAt.getTime() + STATS_COOLDOWN_MS;
  const canFetch = !fetching && now.getTime() >= nextAvailableMs;
  return { fetching, staleFetching, canFetch, nextAvailableMs };
}

function statusFromRows(rows: Map<string, StatsRow>, now: Date): StatsStatus {
  const claim = rows.get(CLAIM_KEY);
  const { fetching, canFetch, nextAvailableMs } = claimAvailability(claim, now);
  return {
    items: STATS_ITEMS.map((item) => {
      const row = rows.get(item.key);
      return {
        key: item.key,
        label: item.label,
        state: row ? row.state : "unfetched",
        fetchedAt: row?.fetchedAt ? row.fetchedAt.toISOString() : "",
        attemptedAt: row ? row.attemptedAt.toISOString() : "",
        error: row?.error ?? "",
      };
    }),
    fetching,
    canFetch,
    nextAvailableAt: canFetch ? "" : new Date(nextAvailableMs).toISOString(),
    lastAttemptAt: claim ? claim.attemptedAt.toISOString() : "",
  };
}

export async function getStatsStatus(
  ctx: Ctx,
  deps: Pick<StatsDeps, "now"> = defaultStatsDeps,
): Promise<StatsStatus> {
  return statusFromRows(await readAllRows(ctx), deps.now());
}

export type StatsFetchItemResult = {
  key: string;
  label: string;
  status: "ok" | "error" | "skipped";
  error: string;
};

export type StatsFetchResult = {
  ok: boolean;
  started: boolean;
  error: string;
  items: StatsFetchItemResult[];
  fetchedAt: string;
  nextAvailableAt: string;
};

// 取得全体の主張を取る。取れたら主張時刻、取れなければ理由を返す。
// クールダウン判定もここで行う（直近の取得開始から24時間）。
async function tryClaimStatsFetch(
  ctx: Ctx,
  now: Date,
): Promise<{ claimTime: Date } | { reason: string; nextAvailableAt: string }> {
  const db = ctx.db<typeof schema>();
  const rows = await readAllRows(ctx);
  const claim = rows.get(CLAIM_KEY);
  if (!claim) {
    const inserted = await db
      .insert(schema.statsCache)
      .values({ key: CLAIM_KEY, payloadJson: "", fetchedAt: null, attemptedAt: now, state: "fetching", error: "" })
      .onConflictDoNothing()
      .returning();
    return inserted.length > 0
      ? { claimTime: now }
      : { reason: "統計の取得が既に実行中です。", nextAvailableAt: "" };
  }
  const { fetching, canFetch, nextAvailableMs } = claimAvailability(claim, now);
  if (fetching) {
    return { reason: "統計の取得が既に実行中です。", nextAvailableAt: "" };
  }
  if (!canFetch) {
    return {
      reason: "クールダウン中です（取得は24時間に1回まで）。",
      nextAvailableAt: new Date(nextAvailableMs).toISOString(),
    };
  }
  // 読み取った状態・時刻と一致する場合だけ主張へ移す（条件付き更新）。
  const updated = await db
    .update(schema.statsCache)
    .set({ state: "fetching", attemptedAt: now, error: "" })
    .where(
      and(
        eq(schema.statsCache.key, CLAIM_KEY),
        eq(schema.statsCache.state, claim.state),
        eq(schema.statsCache.attemptedAt, claim.attemptedAt),
      ),
    )
    .returning();
  return updated.length > 0
    ? { claimTime: now }
    : { reason: "統計の取得が既に実行中です。", nextAvailableAt: "" };
}

async function releaseStatsClaim(
  ctx: Ctx,
  claimTime: Date,
  state: "idle" | "error",
  error: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // attempted_at は取得開始時刻のまま残す（クールダウンの起点）。
  // 主張が別実行へ引き継がれていた場合は上書きしない。
  await db
    .update(schema.statsCache)
    .set({ state, error })
    .where(
      and(
        eq(schema.statsCache.key, CLAIM_KEY),
        eq(schema.statsCache.state, "fetching"),
        eq(schema.statsCache.attemptedAt, claimTime),
      ),
    );
}

async function recordItemSuccess(
  ctx: Ctx,
  item: StatsItemDef,
  payloadJson: string,
  now: Date,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.statsCache)
    .values({ key: item.key, payloadJson, fetchedAt: now, attemptedAt: now, state: "ok", error: "" })
    .onConflictDoUpdate({
      target: schema.statsCache.key,
      set: { payloadJson, fetchedAt: now, attemptedAt: now, state: "ok", error: "" },
    });
}

async function recordItemFailure(
  ctx: Ctx,
  item: StatsItemDef,
  message: string,
  now: Date,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  // payload_json / fetched_at は前回分を保持し、状態だけを更新する。
  await db
    .insert(schema.statsCache)
    .values({ key: item.key, payloadJson: "", fetchedAt: null, attemptedAt: now, state: "error", error: message })
    .onConflictDoUpdate({
      target: schema.statsCache.key,
      set: { attemptedAt: now, state: "error", error: message },
    });
}

export async function runFetchStats(
  ctx: Ctx,
  deps: StatsDeps = defaultStatsDeps,
): Promise<StatsFetchResult> {
  const start = deps.now();
  const claim = await tryClaimStatsFetch(ctx, start);
  if (!("claimTime" in claim)) {
    return {
      ok: false,
      started: false,
      error: claim.reason,
      items: [],
      fetchedAt: "",
      nextAvailableAt: claim.nextAvailableAt,
    };
  }
  const results: StatsFetchItemResult[] = [];
  let stopped = false;
  let stopMessage = "";
  try {
    for (let i = 0; i < STATS_ITEMS.length; i++) {
      const item = STATS_ITEMS[i] as StatsItemDef;
      if (stopped) {
        results.push({ key: item.key, label: item.label, status: "skipped", error: stopMessage });
        continue;
      }
      if (i > 0) await deps.sleep(STATS_REQUEST_INTERVAL_MS);
      try {
        const payload = await deps.fetchJson(item.path);
        const payloadJson = validateStatsPayload(item, payload);
        await recordItemSuccess(ctx, item, payloadJson, deps.now());
        results.push({ key: item.key, label: item.label, status: "ok", error: "" });
      } catch (e) {
        const status = e instanceof StatsFetchError ? e.status : 0;
        const message = e instanceof Error ? e.message : String(e);
        await recordItemFailure(ctx, item, message, deps.now());
        results.push({ key: item.key, label: item.label, status: "error", error: message });
        if (status === 403 || status === 429) {
          // 接続制限では残りを打ち切り、自動リトライしない。
          stopped = true;
          stopMessage = `HTTP ${status}のため残りの取得を打ち切りました`;
        }
      }
    }
  } finally {
    const failed = results.filter((r) => r.status !== "ok");
    await releaseStatsClaim(
      ctx,
      claim.claimTime,
      failed.length > 0 ? "error" : "idle",
      failed.map((r) => `${r.key}: ${r.error}`).join("; "),
    );
  }
  const okCount = results.filter((r) => r.status === "ok").length;
  return {
    ok: okCount === STATS_ITEMS.length,
    started: true,
    error:
      okCount === STATS_ITEMS.length
        ? ""
        : `${STATS_ITEMS.length}項目中${okCount}項目を取得しました。失敗した項目は前回キャッシュを保持しています。`,
    items: results,
    fetchedAt: start.toISOString(),
    nextAvailableAt: new Date(start.getTime() + STATS_COOLDOWN_MS).toISOString(),
  };
}

// ---- クライアントへ返す統計データ（第3単位） ----
// stats_cacheの生payloadは大きい（カード評価11項目×約340枚＋環境速度の
// 全セット分）ため、分析に必要な項目だけに絞って返す。
// - カード評価（全体）: 名前・GIH・母数・IIH・OH・GD・ALSA・ATA
// - カード評価（色別）: 名前・GIH・母数（デッキ分析の色別GIHに使う分だけ。
//   IIH等の色別値は使わないため落とす）
// play_rate（%GP）はトロフィー採用率と定義が異なるため返さない（Issue #35）。
// 生payloadはstats_cacheに残るので、将来別指標として使う余地はある。
// - アーキタイプ別勝率: short_name・summary判定・wins・games
// - 環境速度: PremierDraftのレコードだけ（セット間比較の基準もPremierDraft）
// 保持データのない項目は data=null で返し、クライアントは静的事前計算へ
// フォールバックする。payloadが壊れている場合も同様にnullとする
// （キャッシュを壊さず、判定を止めない）。

export type StatsCardRow = {
  name: string;
  gih: number | null;
  gihN: number | null;
  // 引かなかった場合の勝率（NGIH）。IIH=GIH-NGIHの算出に使う。
  neverGih: number | null;
  iih: number | null;
  oh: number | null;
  gd: number | null;
  alsa: number | null;
  ata: number | null;
};
export type StatsColorRow = {
  shortName: string;
  isSummary: boolean;
  wins: number;
  games: number;
};
export type StatsSpeedRow = {
  expansion: string;
  avgTurns: number;
  sampleSize: number;
  // ターン数（文字列キー）→ 試合数。分布が無い場合は空。
  turns: Record<string, number>;
};
export type StatsDataItem = {
  key: string;
  state: string; // 'ok' | 'error' | 'unfetched'
  fetchedAt: string;
  error: string;
  cards: StatsCardRow[] | null;
  colorRows: StatsColorRow[] | null;
  speedRows: StatsSpeedRow[] | null;
};
export type StatsData = { items: StatsDataItem[] };

const numOrNull = (v: unknown): number | null => (isFiniteNumber(v) ? v : null);

function trimCardRows(payloadJson: string, detailed: boolean): StatsCardRow[] | null {
  try {
    const data: unknown = JSON.parse(payloadJson);
    if (!Array.isArray(data)) return null;
    const rows: StatsCardRow[] = [];
    for (const row of data) {
      const r = asRecord(row);
      if (typeof r.name !== "string" || r.name.trim() === "") continue;
      rows.push({
        name: r.name,
        gih: numOrNull(r.ever_drawn_win_rate),
        gihN: numOrNull(r.ever_drawn_game_count),
        neverGih: detailed ? numOrNull(r.never_drawn_win_rate) : null,
        iih: detailed ? numOrNull(r.drawn_improvement_win_rate) : null,
        oh: detailed ? numOrNull(r.opening_hand_win_rate) : null,
        gd: detailed ? numOrNull(r.drawn_win_rate) : null,
        alsa: detailed ? numOrNull(r.avg_seen) : null,
        ata: detailed ? numOrNull(r.avg_pick) : null,
      });
    }
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

function trimColorRows(payloadJson: string): StatsColorRow[] | null {
  try {
    const data: unknown = JSON.parse(payloadJson);
    if (!Array.isArray(data)) return null;
    const rows: StatsColorRow[] = [];
    for (const row of data) {
      const r = asRecord(row);
      if (!isFiniteNumber(r.wins) || !isFiniteNumber(r.games)) continue;
      rows.push({
        shortName: typeof r.short_name === "string" ? r.short_name : "",
        isSummary: r.is_summary === true,
        wins: r.wins,
        games: r.games,
      });
    }
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

function trimTurns(v: unknown): Record<string, number> {
  const turns: Record<string, number> = {};
  if (Array.isArray(v)) {
    // 配列形式は添字＝ターン数として読む（0番目は使わない）。
    v.forEach((n, i) => {
      if (i > 0 && isFiniteNumber(n) && n > 0) turns[String(i)] = n;
    });
  } else if (v && typeof v === "object") {
    for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
      if (/^\d+$/.test(k) && isFiniteNumber(n) && n > 0) turns[k] = n;
    }
  }
  return turns;
}

function trimSpeedRows(payloadJson: string): StatsSpeedRow[] | null {
  try {
    const data = asRecord(JSON.parse(payloadJson) as unknown).data;
    if (!Array.isArray(data)) return null;
    const rows: StatsSpeedRow[] = [];
    for (const row of data) {
      const r = asRecord(row);
      if (r.event_type !== "PremierDraft") continue;
      if (typeof r.expansion !== "string") continue;
      if (!isFiniteNumber(r.average_game_length) || !isFiniteNumber(r.sample_size)) continue;
      rows.push({
        expansion: r.expansion,
        avgTurns: r.average_game_length,
        sampleSize: r.sample_size,
        turns: trimTurns(r.turns),
      });
    }
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

export async function getStatsData(ctx: Ctx): Promise<StatsData> {
  const rows = await readAllRows(ctx);
  return {
    items: STATS_ITEMS.map((item) => {
      const row = rows.get(item.key);
      const hasCache = Boolean(row?.fetchedAt && row.payloadJson);
      return {
        key: item.key,
        state: row ? row.state : "unfetched",
        fetchedAt: row?.fetchedAt ? row.fetchedAt.toISOString() : "",
        error: row?.error ?? "",
        cards:
          hasCache && item.kind === "card"
            ? trimCardRows(row?.payloadJson ?? "", item.key === "card_all")
            : null,
        colorRows:
          hasCache && item.kind === "color" ? trimColorRows(row?.payloadJson ?? "") : null,
        speedRows:
          hasCache && item.kind === "speed" ? trimSpeedRows(row?.payloadJson ?? "") : null,
      };
    }),
  };
}
