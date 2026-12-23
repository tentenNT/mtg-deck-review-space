// Issue #30 第1単位: 統計取得のクールダウン・単一実行・部分失敗・検証を
// フェイクDBと注入したfetch/sleep/nowで検証する（実時間・実ネットワーク不使用）。
import { describe, test, expect, beforeEach } from "bun:test";
import {
  createStatsFetchJson,
  getStatsData,
  getStatsStatus,
  runFetchStats,
  STATS_CLAIM_TTL_MS,
  STATS_COOLDOWN_MS,
  STATS_ITEMS,
  STATS_MAX_FETCH_MS,
  STATS_REQUEST_INTERVAL_MS,
  StatsFetchError,
  validateStatsPayload,
  type StatsDeps,
} from "./stats";

type Row = {
  key: string;
  payloadJson: string;
  fetchedAt: Date | null;
  attemptedAt: Date;
  state: string;
  error: string;
};
let store = new Map<string, Row>();

// drizzle の and(eq(...), ...) 条件から列名→値を取り出す。
function extractEqPairs(cond: any): Record<string, unknown> {
  const pairs: Record<string, unknown> = {};
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.encoder && typeof node.encoder.name === "string") {
      pairs[node.encoder.name] = node.value;
    }
    if (Array.isArray(node.queryChunks)) node.queryChunks.forEach(walk);
  };
  walk(cond);
  return pairs;
}
const ms = (v: unknown): number =>
  v instanceof Date ? v.getTime() : typeof v === "number" ? v : NaN;

function fakeDb() {
  return {
    select: () => ({
      from: () => Promise.resolve([...store.values()].map((r) => ({ ...r }))),
    }),
    insert: () => ({
      values: (v: Row) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            if (store.has(v.key)) return Promise.resolve([]);
            store.set(v.key, { ...v });
            return Promise.resolve([{ ...v }]);
          },
        }),
        onConflictDoUpdate: ({ set }: { set: Partial<Row> }) => {
          const cur = store.get(v.key);
          store.set(v.key, cur ? { ...cur, ...set } : { ...v });
          return Promise.resolve();
        },
      }),
    }),
    update: () => ({
      set: (s: Partial<Row>) => ({
        where: (cond: any) => {
          const m = extractEqPairs(cond);
          const row = store.get(String(m.key));
          const matches =
            row !== undefined &&
            (m.state === undefined || row.state === m.state) &&
            (m.attempted_at === undefined || row.attemptedAt.getTime() === ms(m.attempted_at));
          const apply = () => {
            if (!matches || !row) return [];
            const updated = { ...row, ...s };
            store.set(row.key, updated);
            return [{ ...updated }];
          };
          // returning() 付き・無しの両方を受ける。
          return Object.assign(Promise.resolve(apply()), {
            returning: () => Promise.resolve(apply()),
          });
        },
      }),
    }),
  };
}
const ctx: any = { db: () => fakeDb(), invalidateQueries: () => {} };

const T0 = new Date("2026-12-24T00:00:00.000Z");
let nowMs = T0.getTime();
let sleeps: number[] = [];
let fetchedPaths: string[] = [];

function cardPayload() {
  return {
    copyright: "x",
    notes: "y",
    data: Array.from({ length: 60 }, (_, i) => ({
      name: `Card ${i}`,
      ever_drawn_win_rate: 0.55,
    })),
  };
}
// 実際の /color_ratings/data 形式: summary行（short_nameが数値）＋
// 単色・2色10アーキタイプ・スプラッシュ・3色の個別行。
function colorPayload(): unknown[] {
  const pairs = ["WU", "UB", "BR", "RG", "WG", "WB", "UR", "BG", "WR", "UG"];
  return [
    { is_summary: true, color_name: "All Decks", short_name: 0, wins: 267341, games: 485481 },
    { is_summary: true, color_name: "Two-color", short_name: 2, wins: 140724, games: 250885 },
    { is_summary: false, color_name: "Mono White", short_name: "W", wins: 100, games: 200 },
    ...pairs.map((pair) => ({
      is_summary: false, color_name: pair, short_name: pair, wins: 550, games: 1000,
    })),
    { is_summary: false, color_name: "RG splash", short_name: "RG+", wins: 60, games: 100 },
    { is_summary: false, color_name: "WUB", short_name: "WUB", wins: 40, games: 80 },
  ];
}
function payloadFor(path: string): unknown {
  if (path.startsWith("/api/card_data")) return cardPayload();
  if (path.startsWith("/color_ratings")) return colorPayload();
  return {
    data: [
      { expansion: "TRK", event_type: "PremierDraft", average_game_length: 8.63, sample_size: 485481 },
    ],
  };
}

function deps(overrides: Partial<StatsDeps> = {}): StatsDeps {
  return {
    now: () => new Date(nowMs),
    sleep: async (msv) => { sleeps.push(msv); },
    fetchJson: async (path) => { fetchedPaths.push(path); return payloadFor(path); },
    ...overrides,
  };
}

beforeEach(() => {
  store = new Map();
  nowMs = T0.getTime();
  sleeps = [];
  fetchedPaths = [];
});

describe("runFetchStats", () => {
  test("全項目を取得して保存し、リクエスト間に6秒間隔を入れる", async () => {
    const result = await runFetchStats(ctx, deps());
    expect(result.ok).toBe(true);
    expect(result.started).toBe(true);
    expect(result.items).toHaveLength(STATS_ITEMS.length);
    expect(fetchedPaths).toHaveLength(STATS_ITEMS.length);
    expect(sleeps).toEqual(
      Array(STATS_ITEMS.length - 1).fill(STATS_REQUEST_INTERVAL_MS),
    );
    expect(store.get("card_all")?.state).toBe("ok");
    expect(store.get("card_RG")?.payloadJson).toContain("Card 0");
    expect(store.get("color_ratings")?.state).toBe("ok");
    expect(store.get("play_draw")?.payloadJson).toContain("average_game_length");
    expect(result.nextAvailableAt).toBe(
      new Date(T0.getTime() + STATS_COOLDOWN_MS).toISOString(),
    );
  });

  test("24時間以内はクールダウンで開始しない", async () => {
    await runFetchStats(ctx, deps());
    fetchedPaths = [];
    nowMs = T0.getTime() + STATS_COOLDOWN_MS - 1;
    const result = await runFetchStats(ctx, deps());
    expect(result.started).toBe(false);
    expect(fetchedPaths).toHaveLength(0);
    expect(result.nextAvailableAt).toBe(
      new Date(T0.getTime() + STATS_COOLDOWN_MS).toISOString(),
    );
    const status = await getStatsStatus(ctx, deps());
    expect(status.canFetch).toBe(false);
    nowMs = T0.getTime() + STATS_COOLDOWN_MS;
    expect((await getStatsStatus(ctx, deps())).canFetch).toBe(true);
  });

  test("取得中は単一実行で開始しない", async () => {
    store.set("__claim__", {
      key: "__claim__", payloadJson: "", fetchedAt: null,
      attemptedAt: T0, state: "fetching", error: "",
    });
    const result = await runFetchStats(ctx, deps());
    expect(result.started).toBe(false);
    expect(fetchedPaths).toHaveLength(0);
    expect((await getStatsStatus(ctx, deps())).fetching).toBe(true);
  });

  test("403で残りを打ち切り、未取得項目は触らない", async () => {
    const failing = deps({
      fetchJson: async (path) => {
        fetchedPaths.push(path);
        if (path.includes("colors=UB")) throw new StatsFetchError(403, "HTTP 403");
        return payloadFor(path);
      },
    });
    const result = await runFetchStats(ctx, failing);
    expect(result.ok).toBe(false);
    const byKey = new Map(result.items.map((i) => [i.key, i.status]));
    expect(byKey.get("card_all")).toBe("ok");
    expect(byKey.get("card_WU")).toBe("ok");
    expect(byKey.get("card_UB")).toBe("error");
    expect(byKey.get("card_BR")).toBe("skipped");
    expect(byKey.get("play_draw")).toBe("skipped");
    expect(store.has("card_BR")).toBe(false);
    // 打ち切り後もクールダウンはかかる（拒否直後に叩き直さない）。
    expect(store.get("__claim__")?.state).toBe("error");
    expect((await getStatsStatus(ctx, deps())).canFetch).toBe(false);
  });

  test("部分失敗では失敗項目の前回キャッシュを保持する", async () => {
    await runFetchStats(ctx, deps());
    const before = store.get("card_RG")?.payloadJson;
    nowMs = T0.getTime() + STATS_COOLDOWN_MS;
    const failing = deps({
      fetchJson: async (path) => {
        if (path.includes("colors=RG")) throw new StatsFetchError(500, "HTTP 500");
        return payloadFor(path);
      },
    });
    const result = await runFetchStats(ctx, failing);
    expect(result.ok).toBe(false);
    expect(result.items.find((i) => i.key === "card_RG")?.status).toBe("error");
    expect(result.items.find((i) => i.key === "play_draw")?.status).toBe("ok");
    const row = store.get("card_RG");
    expect(row?.payloadJson).toBe(before);
    expect(row?.fetchedAt?.getTime()).toBe(T0.getTime());
    expect(row?.state).toBe("error");
  });

  test("検証を通らない応答ではキャッシュを上書きしない", async () => {
    await runFetchStats(ctx, deps());
    const before = store.get("card_all")?.payloadJson;
    nowMs = T0.getTime() + STATS_COOLDOWN_MS;
    const invalid = deps({
      fetchJson: async (path) =>
        path.startsWith("/api/card_data") && !path.includes("colors=")
          ? { data: [] }
          : payloadFor(path),
    });
    const result = await runFetchStats(ctx, invalid);
    expect(result.items.find((i) => i.key === "card_all")?.status).toBe("error");
    expect(store.get("card_all")?.payloadJson).toBe(before);
    expect(store.get("card_all")?.fetchedAt?.getTime()).toBe(T0.getTime());
  });

  test("同時に開始しても一方だけが主張を取得して取得処理を開始する", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    const blocking = deps({
      fetchJson: async (path) => {
        fetchedPaths.push(path);
        if (first) { first = false; await gate; }
        return payloadFor(path);
      },
    });
    const p1 = runFetchStats(ctx, blocking);
    // p1が主張を取り、最初の取得で止まるまで進める。
    await new Promise((r) => setTimeout(r, 0));
    const loser = await runFetchStats(ctx, deps());
    expect(loser.started).toBe(false);
    release();
    const winner = await p1;
    expect(winner.started).toBe(true);
    expect(winner.ok).toBe(true);
    // 取得リクエストは勝者分だけ（敗者は1件も投げていない）。
    expect(fetchedPaths).toHaveLength(STATS_ITEMS.length);
  });

  test("アーキタイプ別勝率の検証: short_name欠落・重複・欠落・不正なwins/gamesを拒否", () => {
    const item = STATS_ITEMS.find((i) => i.key === "color_ratings")!;
    expect(() => validateStatsPayload(item, colorPayload())).not.toThrow();
    const mutate = (fn: (rows: any[]) => void) => {
      const rows = colorPayload() as any[];
      fn(rows);
      return rows;
    };
    // short_name欠落（個別行）
    expect(() => validateStatsPayload(item, mutate((rows) => { delete rows[3].short_name; }))).toThrow();
    // 不正な識別子
    expect(() => validateStatsPayload(item, mutate((rows) => { rows[3].short_name = "XX"; }))).toThrow();
    // 重複
    expect(() => validateStatsPayload(item, mutate((rows) => { rows.push({ ...rows[3] }); }))).toThrow();
    // 必須アーキタイプ欠落（RGを除く）
    expect(() => validateStatsPayload(item, mutate((rows) => {
      const i = rows.findIndex((r) => r.short_name === "RG");
      rows.splice(i, 1);
    }))).toThrow();
    // wins > games / 負数 / 文字列 / NaN
    expect(() => validateStatsPayload(item, mutate((rows) => { rows[3].wins = rows[3].games + 1; }))).toThrow();
    expect(() => validateStatsPayload(item, mutate((rows) => { rows[3].wins = -1; }))).toThrow();
    expect(() => validateStatsPayload(item, mutate((rows) => { rows[3].games = "1000"; }))).toThrow();
    expect(() => validateStatsPayload(item, mutate((rows) => { rows[3].wins = NaN; }))).toThrow();
  });

  test("カード評価のGIH WR検証: 欠落・文字列・NaNを拒否し、nullは許容", () => {
    const item = STATS_ITEMS.find((i) => i.key === "card_all")!;
    const withGih = (v: unknown, omit = false) => {
      const p = cardPayload();
      if (omit) delete (p.data[0] as any).ever_drawn_win_rate;
      else (p.data[0] as any).ever_drawn_win_rate = v;
      return p;
    };
    expect(() => validateStatsPayload(item, withGih(0.55))).not.toThrow();
    expect(() => validateStatsPayload(item, withGih(null))).not.toThrow();
    expect(() => validateStatsPayload(item, withGih(undefined, true))).toThrow();
    expect(() => validateStatsPayload(item, withGih("0.55"))).toThrow();
    expect(() => validateStatsPayload(item, withGih(NaN))).toThrow();
  });

  test("HTTPタイムアウトで取得処理が終了しclaimが解放される", async () => {
    // 最大所要時間がclaim TTL内に収まることが単一実行の前提。
    expect(STATS_MAX_FETCH_MS).toBeLessThan(STATS_CLAIM_TTL_MS);
    // 応答しないfetch。abort signalでだけ終わる。
    const hangingFetch = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      })) as typeof fetch;
    const result = await runFetchStats(
      ctx,
      deps({ fetchJson: createStatsFetchJson(hangingFetch, 10) }),
    );
    expect(result.started).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.items).toHaveLength(STATS_ITEMS.length);
    expect(result.items.every((i) => i.status === "error")).toBe(true);
    expect(result.items[0]?.error).toContain("HTTPタイムアウト");
    // claimはfetchingのまま残らず解放されている（クールダウンはかかる）。
    expect(store.get("__claim__")?.state).toBe("error");
    const status = await getStatsStatus(ctx, deps());
    expect(status.fetching).toBe(false);
    expect(status.canFetch).toBe(false);
  });

  test("古いfetching claimはstatusのcanFetchと開始可否が一致する", async () => {
    store.set("__claim__", {
      key: "__claim__", payloadJson: "", fetchedAt: null,
      attemptedAt: T0, state: "fetching", error: "",
    });
    // TTLちょうど: まだ実行中扱いで、表示も開始も不可。
    nowMs = T0.getTime() + STATS_CLAIM_TTL_MS;
    expect((await getStatsStatus(ctx, deps())).canFetch).toBe(false);
    expect((await runFetchStats(ctx, deps())).started).toBe(false);
    // TTL超: クールダウン24時間を無視して引き継げる。表示も開始も可。
    nowMs = T0.getTime() + STATS_CLAIM_TTL_MS + 1;
    const status = await getStatsStatus(ctx, deps());
    expect(status.fetching).toBe(false);
    expect(status.canFetch).toBe(true);
    expect(status.nextAvailableAt).toBe("");
    const result = await runFetchStats(ctx, deps());
    expect(result.started).toBe(true);
    expect(result.ok).toBe(true);
  });

  test("未取得状態のステータスは unfetched で取得可能", async () => {
    const status = await getStatsStatus(ctx, deps());
    expect(status.canFetch).toBe(true);
    expect(status.fetching).toBe(false);
    expect(status.items).toHaveLength(STATS_ITEMS.length);
    expect(status.items.every((i) => i.state === "unfetched")).toBe(true);
  });

  test("getStatsDataは必要項目だけに絞り、未取得・壊れたpayloadはnullにする", async () => {
    store.set("card_all", {
      key: "card_all",
      payloadJson: JSON.stringify([
        {
          name: "Card A", ever_drawn_win_rate: 0.6, ever_drawn_game_count: 1000,
          drawn_improvement_win_rate: 0.012, never_drawn_win_rate: 0.588, play_rate: 0.5,
          opening_hand_win_rate: 0.56, drawn_win_rate: 0.57,
          avg_seen: 3.5, avg_pick: 4.5, url: "https://example.invalid/x",
        },
        { name: "Card B", ever_drawn_win_rate: null },
      ]),
      fetchedAt: T0, attemptedAt: T0, state: "ok", error: "",
    });
    store.set("card_RG", {
      key: "card_RG",
      payloadJson: JSON.stringify([
        { name: "Card A", ever_drawn_win_rate: 0.65, play_rate: 0.8, drawn_improvement_win_rate: 0.02 },
      ]),
      fetchedAt: T0, attemptedAt: T0, state: "ok", error: "",
    });
    store.set("color_ratings", {
      key: "color_ratings",
      payloadJson: JSON.stringify(colorPayload()),
      fetchedAt: T0, attemptedAt: T0, state: "ok", error: "",
    });
    store.set("play_draw", {
      key: "play_draw",
      payloadJson: JSON.stringify({
        data: [
          { expansion: "TRK", event_type: "PremierDraft", average_game_length: 8.63, sample_size: 485481, win_rate_on_play: 0.54, turns: { "7": 100, "11": 50 } },
          { expansion: "TRK", event_type: "QuickDraft", average_game_length: 8.9, sample_size: 1000, turns: {} },
        ],
      }),
      fetchedAt: T0, attemptedAt: T0, state: "ok", error: "",
    });
    store.set("card_WU", {
      key: "card_WU", payloadJson: "{broken", fetchedAt: T0, attemptedAt: T0, state: "ok", error: "",
    });

    const data = await getStatsData(ctx);
    const byKey = new Map(data.items.map((i) => [i.key, i]));
    expect(data.items).toHaveLength(STATS_ITEMS.length);
    expect(byKey.get("card_all")?.cards?.[0]).toEqual({
      name: "Card A", gih: 0.6, gihN: 1000, neverGih: 0.588, iih: 0.012,
      oh: 0.56, gd: 0.57, alsa: 3.5, ata: 4.5,
    });
    expect(byKey.get("card_all")?.cards?.[1]?.gih).toBeNull();
    // play_rate（%GP）はトロフィー採用率と定義が異なるため返さない（Issue #35）
    expect(byKey.get("card_all")?.cards?.[0]).not.toHaveProperty("playRate");
    expect(byKey.get("card_RG")?.cards?.[0]).not.toHaveProperty("playRate");
    // 色別はIIH等を落とす
    expect(byKey.get("card_RG")?.cards?.[0]?.iih).toBeNull();
    expect(byKey.get("card_RG")?.cards?.[0]?.gih).toBe(0.65);
    expect(byKey.get("color_ratings")?.colorRows?.length).toBeGreaterThan(10);
    // 環境速度はPremierDraftだけ、先手勝率は含めない
    const speed = byKey.get("play_draw")?.speedRows;
    expect(speed).toHaveLength(1);
    expect(speed?.[0]?.turns).toEqual({ "7": 100, "11": 50 });
    expect(byKey.get("card_WU")?.cards).toBeNull();
    expect(byKey.get("card_UB")?.state).toBe("unfetched");
    expect(byKey.get("card_UB")?.cards).toBeNull();
  });
});
