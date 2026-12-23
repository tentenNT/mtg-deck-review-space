// Issue #30 第1単位: 統計取得のクールダウン・単一実行・部分失敗・検証を
// フェイクDBと注入したfetch/sleep/nowで検証する（実時間・実ネットワーク不使用）。
import { describe, test, expect, beforeEach } from "bun:test";
import {
  getStatsStatus,
  runFetchStats,
  STATS_COOLDOWN_MS,
  STATS_ITEMS,
  STATS_REQUEST_INTERVAL_MS,
  StatsFetchError,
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
function payloadFor(path: string): unknown {
  if (path.startsWith("/api/card_data")) return cardPayload();
  if (path.startsWith("/color_ratings"))
    return Array.from({ length: 12 }, () => ({ short_name: "RG", wins: 10, games: 20 }));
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

  test("未取得状態のステータスは unfetched で取得可能", async () => {
    const status = await getStatsStatus(ctx, deps());
    expect(status.canFetch).toBe(true);
    expect(status.fetching).toBe(false);
    expect(status.items).toHaveLength(STATS_ITEMS.length);
    expect(status.items.every((i) => i.state === "unfetched")).toBe(true);
  });
});
