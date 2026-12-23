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
