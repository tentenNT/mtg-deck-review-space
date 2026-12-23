// 17Lands統計キャッシュ（getStats応答）を分析用オーバーレイへ整形する。
// 静的事前計算（precompute.json）の数値を、キャッシュがある項目だけ
// 17Lands取得値で上書きするための材料。対応付かないカード・欠落項目は
// 静的値を残す（フォールバック）。
import { fmt0, fmt1, normalize } from "./analysis";
import { summarizeStats } from "./statsStatus";

export type StatsCardRowLike = {
  name: string;
  gih: number | null;
  gihN: number | null;
  neverGih: number | null;
  iih: number | null;
  playRate: number | null;
  oh: number | null;
  gd: number | null;
  alsa: number | null;
  ata: number | null;
};
export type StatsDataItemLike = {
  key: string;
  state: string;
  fetchedAt: string;
  error: string;
  cards: StatsCardRowLike[] | null;
  colorRows: { shortName: string; isSummary: boolean; wins: number; games: number }[] | null;
  speedRows:
    | { expansion: string; avgTurns: number; sampleSize: number; turns: Record<string, number> }[]
    | null;
};
export type StatsDataLike = { items: StatsDataItemLike[] };

export interface ArchetypeWrRow {
  pair: string;
  wr: number;
  games: number;
}

export interface SpeedProfile {
  avgTurns: number;
  sampleSize: number;
  // 7ターン以内に終わる試合の割合（分布が無ければ null）
  earlyShare: number | null;
  // 11ターン以上かかる試合の割合（分布が無ければ null）
  lateShare: number | null;
  // 全セット（PremierDraft、母数1万以上）の平均ターン数の範囲と中央値
  benchmarkCount: number;
  benchmarkMin: number;
  benchmarkMax: number;
  benchmarkMedian: number;
  // TRKより遅いセットの割合（0〜1）。小さいほど速い側。
  slowerShare: number;
}

export interface StatsOverlay {
  // カード評価（全体）。正規化名 → 行
  cardAll: Map<string, StatsCardRowLike> | null;
  // 色別カード評価。ペア → 正規化名 → 行
  cardByPair: Map<string, Map<string, StatsCardRowLike>>;
  // 環境平均GIH（母数で重み付け）。card_allが無ければ null
  formatMeanGih: number | null;
  // 2色10アーキタイプの勝率（勝率降順）。無ければ null
  archetypes: ArchetypeWrRow[] | null;
  speed: SpeedProfile | null;
  // 出典行（第2単位の表示方針と統一。揃っていない場合は単一日付で代表させない）
  sourceLine: string;
  // 分析へ実際に適用できた項目キーと、適用できず静的値を使う項目キー。
  // 取得自体が成功していても、充足度が足りなければ fallback 側に入る
  // （例: アーキタイプ勝率が9/10件で環境表に使えない場合）。
  appliedKeys: string[];
  fallbackKeys: string[];
  // 部分取得・充足不足で静的値へ代替した理由（パケット注記用）。
  fallbackNotes: string[];
  // 統計の版を識別する文字列（項目ごとの取得日時・状態）。分析時点と
  // 現在で食い違えば、表示中の分析が古い統計由来だと分かる。
  stamp: string;
}

const PAIRS = ["WU", "UB", "BR", "RG", "WG", "WB", "UR", "BG", "WR", "UG"];

function cardMap(rows: StatsCardRowLike[] | null): Map<string, StatsCardRowLike> | null {
  if (!rows || rows.length === 0) return null;
  const map = new Map<string, StatsCardRowLike>();
  for (const row of rows) map.set(normalize(row.name), row);
  return map;
}

function speedProfile(
  rows: StatsDataItemLike["speedRows"],
): SpeedProfile | null {
  if (!rows || rows.length === 0) return null;
  const trk = rows.find((r) => r.expansion === "TRK");
  if (!trk) return null;
  const turnEntries = Object.entries(trk.turns)
    .map(([t, n]) => [Number(t), n] as [number, number])
    .filter(([t, n]) => Number.isFinite(t) && n > 0);
  const turnTotal = turnEntries.reduce((a, [, n]) => a + n, 0);
  const share = (pred: (t: number) => boolean): number | null =>
    turnTotal > 0
      ? turnEntries.filter(([t]) => pred(t)).reduce((a, [, n]) => a + n, 0) / turnTotal
      : null;
  // 基準は母数の小さいセットを除く（平均ターン数が不安定なため）。
  const bench = rows
    .filter((r) => r.sampleSize >= 10000)
    .map((r) => r.avgTurns)
    .sort((a, b) => a - b);
  const median =
    bench.length === 0
      ? trk.avgTurns
      : bench.length % 2 === 1
        ? (bench[(bench.length - 1) / 2] ?? trk.avgTurns)
        : ((bench[bench.length / 2 - 1] ?? trk.avgTurns) + (bench[bench.length / 2] ?? trk.avgTurns)) / 2;
  return {
    avgTurns: trk.avgTurns,
    sampleSize: trk.sampleSize,
    earlyShare: share((t) => t <= 7),
    lateShare: share((t) => t >= 11),
    benchmarkCount: bench.length,
    benchmarkMin: bench[0] ?? trk.avgTurns,
    benchmarkMax: bench[bench.length - 1] ?? trk.avgTurns,
    benchmarkMedian: median,
    slowerShare:
      bench.length > 0 ? bench.filter((v) => v > trk.avgTurns).length / bench.length : 0.5,
  };
}

export function buildStatsOverlay(data: StatsDataLike): StatsOverlay {
  const byKey = new Map(data.items.map((i) => [i.key, i]));
  const cardAll = cardMap(byKey.get("card_all")?.cards ?? null);
  const cardByPair = new Map<string, Map<string, StatsCardRowLike>>();
  for (const pair of PAIRS) {
    const map = cardMap(byKey.get(`card_${pair}`)?.cards ?? null);
    if (map) cardByPair.set(pair, map);
  }

  let formatMeanGih: number | null = null;
  if (cardAll) {
    let sum = 0;
    let weight = 0;
    for (const row of cardAll.values()) {
      if (row.gih !== null && row.gihN !== null && row.gihN > 0) {
        sum += row.gih * row.gihN;
        weight += row.gihN;
      }
    }
    if (weight > 0) formatMeanGih = sum / weight;
  }

  let archetypes: ArchetypeWrRow[] | null = null;
  let archetypeCount = 0;
  const colorRows = byKey.get("color_ratings")?.colorRows ?? null;
  if (colorRows) {
    const rows = PAIRS.flatMap((pair) => {
      const row = colorRows.find((r) => !r.isSummary && r.shortName === pair);
      return row && row.games > 0
        ? [{ pair, wr: row.wins / row.games, games: row.games }]
        : [];
    });
    archetypeCount = rows.length;
    // 10アーキタイプ揃った場合だけ環境表として使う（欠けた表で位置を誤認させない）。
    if (rows.length === PAIRS.length) {
      archetypes = rows.sort((a, b) => b.wr - a.wr);
    }
  }

  // 取得の成功状態と、分析へ適用できた充足度は分けて管理する。
  // 取得できていても充足度が足りない項目は fallback として記録し、
  // 理由をパケット注記に残す（静的値を使ったことが追えるように）。
  const speed = speedProfile(byKey.get("play_draw")?.speedRows ?? null);
  const appliedKeys: string[] = [];
  const fallbackKeys: string[] = [];
  const fallbackNotes: string[] = [];
  for (const item of data.items) {
    let applied = false;
    if (item.key === "card_all") applied = cardAll !== null;
    else if (item.key.startsWith("card_")) applied = cardByPair.has(item.key.slice(5));
    else if (item.key === "color_ratings") applied = archetypes !== null;
    else if (item.key === "play_draw") applied = speed !== null;
    else applied = false;
    (applied ? appliedKeys : fallbackKeys).push(item.key);
  }
  if (!archetypes && colorRows && colorRows.length > 0) {
    fallbackNotes.push(
      `アーキタイプ別勝率は10件中${archetypeCount}件のため環境表に使わず、静的事前計算のアーキタイプ勝率で代替`,
    );
  }
  if (!speed && byKey.get("play_draw")?.speedRows?.length) {
    fallbackNotes.push("環境速度はTRKのレコードが無いため使わず、静的事前計算で代替");
  }

  const summary = summarizeStats({
    items: data.items.map((i) => ({
      key: i.key,
      label: i.key,
      state: i.state,
      fetchedAt: i.fetchedAt,
      attemptedAt: "",
      error: i.error,
    })),
    fetching: false,
    canFetch: false,
    nextAvailableAt: "",
    lastAttemptAt: "",
  });

  return {
    cardAll,
    cardByPair,
    formatMeanGih,
    archetypes,
    speed,
    sourceLine: summary.sourceLine,
    appliedKeys,
    fallbackKeys,
    fallbackNotes,
    stamp: data.items.map((i) => `${i.key}:${i.state}:${i.fetchedAt}`).join("|"),
  };
}

// IIH（pp単位）の算出。静的事前計算の iih はpp単位（例: -0.7）。
// drawn_improvement_win_rate の単位（割合かppか）に依存しないよう、
// GIHとNGIH（引かなかった場合の勝率）が揃えば差から算出する。
// 揃わない場合は drawn_improvement_win_rate を使い、絶対値0.2以下は
// 割合としてppへ換算する（IIHが20ppを超えることは現実にないため）。
export function iihToPp(row: StatsCardRowLike): number | null {
  if (row.gih !== null && row.neverGih !== null) return (row.gih - row.neverGih) * 100;
  if (row.iih === null) return null;
  return Math.abs(row.iih) <= 0.2 ? row.iih * 100 : row.iih;
}

function speedLabel(slowerShare: number): string {
  if (slowerShare >= 0.75) return "かなり速い側";
  if (slowerShare >= 0.6) return "速い側";
  if (slowerShare <= 0.25) return "かなり遅い側";
  if (slowerShare <= 0.4) return "遅い側";
  return "中ほど";
}

// パケットの環境プロファイル節。キャッシュが無い部分は行自体を出さず、
// 静的事前計算の数値（データ行のアーキタイプ勝率等）に委ねる。
export function environmentLines(overlay: StatsOverlay, pair: string): string[] {
  const lines: string[] = [];
  if (overlay.archetypes) {
    const rank = overlay.archetypes.findIndex((r) => r.pair === pair) + 1;
    const fmtRow = (r: ArchetypeWrRow) =>
      `${r.pair}${r.pair === pair ? "★" : ""} ${fmt1(r.wr * 100)}%(${fmt0(r.games / 1000)}k)`;
    lines.push("## 環境プロファイル（17Lands取得値）");
    lines.push(
      `アーキタイプ別勝率（PremierDraft、勝率降順、括弧内は試合数）: ${overlay.archetypes
        .slice(0, 5)
        .map(fmtRow)
        .join(" / ")}`,
    );
    lines.push(
      `同・下位: ${overlay.archetypes.slice(5).map(fmtRow).join(" / ")}` +
        (rank > 0 ? `（自デッキ${pair}は10中${rank}位）` : ""),
    );
    lines.push(
      "注: アーキタイプ勝率は、強いカードを引いた人ほどその色に寄る自己選択バイアスを含む。数%程度の差を色の優劣と断定しないこと。",
    );
  }
  if (overlay.speed) {
    const s = overlay.speed;
    if (lines.length === 0) lines.push("## 環境プロファイル（17Lands取得値）");
    const dist =
      s.earlyShare !== null && s.lateShare !== null
        ? `、7ターン以内に終わる試合${fmt1(s.earlyShare * 100)}%、11ターン以上${fmt1(s.lateShare * 100)}%`
        : "";
    lines.push(
      `環境速度: 平均${fmt1(s.avgTurns)}ターン（${fmt0(s.sampleSize / 1000)}k試合${dist}）。` +
        `全セットPremierDraft（母数1万以上の${s.benchmarkCount}セット）の平均ターンは${fmt1(s.benchmarkMin)}〜${fmt1(s.benchmarkMax)}、中央値${fmt1(s.benchmarkMedian)}で、TRKは${speedLabel(s.slowerShare)}。`,
    );
  }
  return lines;
}

// 分析時点の統計の版と現在の版が食い違うか（統計更新後に古い分析を
// 表示し続けていないかの判定）。どちらかが未取得（null）なら、
// 片方だけ取得済みの場合も「更新された」とみなす。
export function isStatsStale(
  analysisStamp: string | null,
  currentStamp: string | null,
): boolean {
  return analysisStamp !== currentStamp;
}

// モックタブの表示状態。分析は統計キャッシュに追随して自動再計算される
// 一方、判定文は生成時点の統計に基づく。両者の統計時点が食い違う場合は
// その旨を画面で明示し、判定の再生成は明示操作でのみ行う。
export type MockJudgeStatsState =
  | "no-judge" // 判定が無い（分析のみ表示中）
  | "matched" // 分析と判定が同じ統計時点
  | "mismatched"; // 統計更新後、分析だけ新しい統計時点

export function mockJudgeStatsState(
  judgeStamp: string | null,
  currentStamp: string | null,
  hasJudge: boolean,
): MockJudgeStatsState {
  if (!hasJudge) return "no-judge";
  return isStatsStale(judgeStamp, currentStamp) ? "mismatched" : "matched";
}
