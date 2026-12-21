// モックドラフトのキャッシュ種別分離・画像再試行・自己回復の回帰テスト。
// fetch と DB を差し替えて Actions.fetchMockDraft / fetchDraft を実コードで実行する。
// 実行: bun test
import { describe, test, expect, beforeEach } from "bun:test";
import { Actions } from "./actions";
import * as schema from "./schema";

// ---- フェイクDB（draftCache の条件付き更新の意味まで再現） ----
type Row = {
  draftId: string;
  picklogText: string;
  pickCount: number;
  bundleJson: string | null;
  fetchedAt?: Date;
};
let store = new Map<string, Row>();

function extractEqPairs(cond: any): Record<string, unknown> {
  const pairs: Record<string, unknown> = {};
  let sqlText = "";
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (Array.isArray(node.value) && node.value.every((v: unknown) => typeof v === "string")) {
      sqlText += node.value.join("");
    }
    if (node.encoder && typeof node.encoder.name === "string") {
      pairs[node.encoder.name] = node.value;
    }
    if (Array.isArray(node.queryChunks)) node.queryChunks.forEach(walk);
  };
  walk(cond);
  if (/is null/i.test(sqlText)) pairs.__bundleJsonIsNull = true;
  return pairs;
}

function fakeDb() {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () =>
          Promise.resolve(table === schema.draftCache ? [...store.values()] : []),
      }),
    }),
    insert: (table: unknown) => ({
      values: (v: Row) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            if (table !== schema.draftCache || store.has(v.draftId)) return Promise.resolve([]);
            const row = { ...v };
            store.set(v.draftId, row);
            return Promise.resolve([row]);
          },
        }),
        onConflictDoUpdate: ({ set }: { set: Partial<Row> }) => {
          if (table === schema.draftCache) {
            const cur = store.get(v.draftId);
            store.set(v.draftId, cur ? { ...cur, ...set } : { ...v });
          }
          return Promise.resolve();
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (s: Partial<Row>) => ({
        where: (cond: any) => ({
          returning: () => {
            if (table !== schema.draftCache) return Promise.resolve([]);
            const m = extractEqPairs(cond);
            const row = store.get(String(m.draft_id));
            const bundleMatches =
              row !== undefined &&
              (m.__bundleJsonIsNull === true
                ? row.bundleJson === null
                : m.bundle_json !== null && row.bundleJson === m.bundle_json);
            if (!row || !bundleMatches) return Promise.resolve([]);
            const updated = { ...row, ...s };
            store.set(row.draftId, updated);
            return Promise.resolve([updated]);
          },
        }),
      }),
    }),
  };
}
const ctx: any = { db: () => fakeDb(), invalidateQueries: () => {} };

const fetchMockDraft = (Actions as any).fetchMockDraft.handler as (
  c: any,
  a: { url: string },
) => Promise<any>;
const fetchDraft = (Actions as any).fetchDraft.handler as (
  c: any,
  a: { url: string },
) => Promise<any>;

// ---- fetch スタブ ----
let counts: Record<string, number> = {};
let scryfallMode: "ok" | "http500" | "jaThrow" = "ok";
let last17Path = "";

function mockPayload() {
  return {
    expansion: "TRK",
    picks: [
      {
        pack_number: 0,
        pick_number: 0,
        pick: { name: "Card A" },
        available: [{ name: "Card A" }, { name: "Card B" }],
      },
      {
        pack_number: 0,
        pick_number: 1,
        pick: { name: "Card B" },
        available: [{ name: "Card B" }],
      },
    ],
  };
}

function installFetch() {
  counts = {};
  last17Path = "";
  (globalThis as any).fetch = async (url: string) => {
    const u = String(url);
    if (u.includes("17lands.com")) {
      counts.lands = (counts.lands ?? 0) + 1;
      last17Path = u;
      return { ok: true, status: 200, json: async () => mockPayload() };
    }
    if (u.includes("scryfall.com")) {
      counts.scryfall = (counts.scryfall ?? 0) + 1;
      const isJa = decodeURIComponent(u).includes("lang:ja");
      if (scryfallMode === "http500") return { ok: false, status: 500, json: async () => ({}) };
      if (scryfallMode === "jaThrow" && isJa) throw new Error("ja network down");
      const data = isJa
        ? [{ name: "Card A", image_uris: { normal: "https://img/ja-a.webp" } }]
        : [
            { name: "Card A", image_uris: { normal: "https://img/en-a.webp" } },
            { name: "Card B", image_uris: { normal: "https://img/en-b.webp" } },
          ];
      return { ok: true, status: 200, json: async () => ({ data, has_more: false }) };
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
}

const mockUrl = (id: string) => `https://www.17lands.com/site_draft_replay/${id}/1/1`;

beforeEach(() => {
  store = new Map();
  scryfallMode = "ok";
  installFetch();
});

describe("Scryfall失敗の回復", () => {
  test("初回失敗でも次回アクセスでScryfallだけ再試行し、画像が付く", async () => {
    const id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    scryfallMode = "http500";
    const r1 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r1.ok).toBe(true);
    expect(r1.pool.map((c: any) => c.image)).toEqual(["", ""]);
    const stored1 = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored1.imagesComplete).toBe(false);
    const landsAfterFirst = counts.lands;

    scryfallMode = "ok";
    const r2 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r2.ok).toBe(true);
    expect(r2.cached).toBe(true); // 17Landsへは再取得していない
    expect(counts.lands).toBe(landsAfterFirst);
    expect(r2.pool.map((c: any) => c.image)).toEqual([
      "https://img/ja-a.webp",
      "https://img/en-b.webp",
    ]);
    const stored2 = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored2.imagesComplete).toBe(true);

    // 完全になったらScryfallも再試行しない
    const scryAfterSecond = counts.scryfall;
    const r3 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r3.ok).toBe(true);
    expect(counts.scryfall).toBe(scryAfterSecond);
  });

  test("日本語版だけ失敗した場合は英語版で表示し、回復後に日本語版へ差し替わる", async () => {
    const id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    scryfallMode = "jaThrow";
    const r1 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r1.ok).toBe(true);
    expect(r1.pool.map((c: any) => c.image)).toEqual([
      "https://img/en-a.webp",
      "https://img/en-b.webp",
    ]);
    expect(JSON.parse(store.get(id)!.bundleJson!).imagesComplete).toBe(false);

    scryfallMode = "ok";
    const r2 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r2.pool[0].image).toBe("https://img/ja-a.webp");
    expect(JSON.parse(store.get(id)!.bundleJson!).imagesComplete).toBe(true);
  });

  test("imagesCompleteの無い旧形式モックキャッシュもScryfall再試行で回復する", async () => {
    const id = "cccccccccccccccccccccccccccccccc";
    const legacy = {
      mock: true,
      expansion: "TRK",
      pool: [
        { index: 0, name: "Card A", image: "" },
        { index: 1, name: "Card B", image: "" },
      ],
      picklogText: "P1P1 取: Card A\nP1P2 取: Card B\n",
      pickCount: 2,
    };
    store.set(id, {
      draftId: id,
      picklogText: legacy.picklogText,
      pickCount: 2,
      bundleJson: JSON.stringify(legacy),
    });
    const r = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r.ok).toBe(true);
    expect(counts.lands ?? 0).toBe(0);
    expect(r.pool.map((c: any) => c.image)).toEqual([
      "https://img/ja-a.webp",
      "https://img/en-b.webp",
    ]);
    expect(JSON.parse(store.get(id)!.bundleJson!).imagesComplete).toBe(true);
  });

  test("imagesComplete=trueでも画像が空の旧キャッシュはSDS画像で回復する", async () => {
    const id = "44444444444444444444444444444444";
    const legacy = {
      mock: true,
      kind: "mock",
      expansion: "TRK",
      pool: [
        { index: 0, name: "Torbran, Thane of Red Fell", image: "" },
        { index: 1, name: "Card A", image: "https://img/ja-a.webp" },
      ],
      picklogText: "P1P1 取: Torbran, Thane of Red Fell\nP1P2 取: Card A\n",
      pickCount: 2,
      imagesComplete: true,
    };
    store.set(id, {
      draftId: id,
      picklogText: legacy.picklogText,
      pickCount: 2,
      bundleJson: JSON.stringify(legacy),
    });
    (globalThis as any).fetch = async (url: string) => {
      const u = String(url);
      if (u.includes("17lands.com")) {
        counts.lands = (counts.lands ?? 0) + 1;
        return { ok: true, status: 200, json: async () => mockPayload() };
      }
      if (u.includes("scryfall.com")) {
        counts.scryfall = (counts.scryfall ?? 0) + 1;
        const decoded = decodeURIComponent(u);
        const isJa = decoded.includes("lang:ja");
        const data = decoded.includes("set:sds")
          ? [
              {
                name: "Torbran, Thane of Red Fell",
                set: "sds",
                image_uris: {
                  normal: isJa ? "https://img/sds-ja.webp" : "https://img/sds-en.webp",
                },
              },
            ]
          : [
              {
                name: "Card A",
                set: "trk",
                image_uris: {
                  normal: isJa ? "https://img/ja-a.webp" : "https://img/en-a.webp",
                },
              },
            ];
        return { ok: true, status: 200, json: async () => ({ data, has_more: false }) };
      }
      throw new Error(`unexpected fetch: ${u}`);
    };

    const r = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r.ok).toBe(true);
    expect(counts.lands ?? 0).toBe(0);
    expect(r.pool.map((c: any) => c.image)).toEqual([
      "https://img/sds-ja.webp",
      "https://img/ja-a.webp",
    ]);
    const stored = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored.imagesComplete).toBe(true);
    expect(stored.imagesAbsent).toEqual([]);
  });

  test("画像が無いと確定したカードは再試行し続けない", async () => {
    const id = "55555555555555555555555555555555";
    const payload = {
      expansion: "TRK",
      picks: [
        {
          pack_number: 0,
          pick_number: 0,
          pick: { name: "Card A" },
          available: [{ name: "Card A" }],
        },
        {
          pack_number: 0,
          pick_number: 1,
          pick: { name: "Ghost Card" },
          available: [{ name: "Ghost Card" }],
        },
      ],
    };
    (globalThis as any).fetch = async (url: string) => {
      const u = String(url);
      if (u.includes("17lands.com")) {
        counts.lands = (counts.lands ?? 0) + 1;
        return { ok: true, status: 200, json: async () => payload };
      }
      if (u.includes("scryfall.com")) {
        counts.scryfall = (counts.scryfall ?? 0) + 1;
        const decoded = decodeURIComponent(u);
        if (decoded.includes('!"Ghost Card"')) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ object: "error", code: "not_found" }),
          };
        }
        const isJa = decoded.includes("lang:ja");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                name: "Card A",
                set: "trk",
                image_uris: {
                  normal: isJa ? "https://img/ja-a.webp" : "https://img/en-a.webp",
                },
              },
            ],
            has_more: false,
          }),
        };
      }
      throw new Error(`unexpected fetch: ${u}`);
    };

    const r1 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r1.ok).toBe(true);
    expect(r1.pool.map((c: any) => c.image)).toEqual(["https://img/ja-a.webp", ""]);
    const stored = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored.imagesComplete).toBe(true);
    expect(stored.imagesAbsent).toEqual(["Ghost Card"]);

    const scryAfterFirst = counts.scryfall;
    const r2 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r2.ok).toBe(true);
    expect(counts.lands).toBe(1);
    expect(counts.scryfall).toBe(scryAfterFirst);
  });

  test("429による不完全な再取得では既存キャッシュの画像を失わない", async () => {
    const id = "66666666666666666666666666666666";
    const cached = {
      mock: true,
      kind: "mock",
      expansion: "TRK",
      pool: [
        { index: 0, name: "Card A", image: "https://img/ja-a.webp" },
        { index: 1, name: "Card B", image: "https://img/en-b.webp" },
      ],
      picklogText: "P1P1 取: Card A\nP1P2 取: Card B\n",
      pickCount: 2,
      imagesComplete: false,
      imagesAbsent: [],
    };
    store.set(id, {
      draftId: id,
      picklogText: cached.picklogText,
      pickCount: 2,
      bundleJson: JSON.stringify(cached),
    });
    (globalThis as any).fetch = async (url: string) => {
      const u = String(url);
      if (u.includes("17lands.com")) {
        counts.lands = (counts.lands ?? 0) + 1;
        return { ok: true, status: 200, json: async () => mockPayload() };
      }
      if (u.includes("scryfall.com")) {
        counts.scryfall = (counts.scryfall ?? 0) + 1;
        return {
          ok: false,
          status: 429,
          headers: { get: () => null },
          json: async () => ({}),
        };
      }
      throw new Error(`unexpected fetch: ${u}`);
    };

    const r = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r.ok).toBe(true);
    expect(counts.lands ?? 0).toBe(0);
    expect(counts.scryfall).toBe(1);
    expect(r.pool.map((c: any) => c.image)).toEqual([
      "https://img/ja-a.webp",
      "https://img/en-b.webp",
    ]);
    const stored = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored.imagesComplete).toBe(false);
    expect(stored.imagesAbsent).toEqual([]);
    expect(stored.pool.map((c: any) => c.image)).toEqual([
      "https://img/ja-a.webp",
      "https://img/en-b.webp",
    ]);
  });
});

describe("実ドラフトとモックの種別分離", () => {
  test("モックタブは実ドラフトURLと素のIDを拒否し、取得もしない", async () => {
    const id = "dddddddddddddddddddddddddddddddd";
    const r1 = await fetchMockDraft(ctx, { url: `https://www.17lands.com/draft/${id}/1/1` });
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain("モックドラフトのURLではありません");
    const r2 = await fetchMockDraft(ctx, { url: id });
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain("モックドラフトのURLではありません");
    expect(counts.lands ?? 0).toBe(0);
    expect(store.size).toBe(0);
  });

  test("実ドラフトの完成キャッシュをモック取得で上書きしない", async () => {
    const id = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const realBundle = {
      record: "6勝3敗",
      format: "QuickDraft",
      colors: "RG",
      provisional: false,
      defaultMainDeckIndex: 0,
      decks: [{ index: 0, deckText: "Deck\n40 Card A\n", colors: "RG" }],
      usage: [],
      diffs: [],
      summaryLines: [],
      diffLines: [],
      picklogText: "P1P1 取: Card A\n",
      pickCount: 1,
    };
    store.set(id, {
      draftId: id,
      picklogText: realBundle.picklogText,
      pickCount: 1,
      bundleJson: JSON.stringify(realBundle),
    });
    const r = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("実ドラフトとしてキャッシュされています");
    expect(counts.lands ?? 0).toBe(0);
    const stored = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored.decks.length).toBe(1);
    expect(stored.mock).toBeUndefined();
  });

  test("モックのキャッシュを実ドラフト経路で取り込まない", async () => {
    const id = "ffffffffffffffffffffffffffffffff";
    const r0 = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r0.ok).toBe(true);
    const landsAfterMock = counts.lands;
    const r = await fetchDraft(ctx, { url: `https://www.17lands.com/draft/${id}/1/1` });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("モックドラフトとしてキャッシュされています");
    expect(counts.lands).toBe(landsAfterMock); // 実経路の取得は行わない
    const stored = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored.mock).toBe(true);
    expect(stored.decks).toBeUndefined();
  });

  test("API形式のモックURLは実経路でモックタブへ誘導され、モックタブでは受理される", async () => {
    const id = "11111111111111111111111111111111";
    const apiUrl = `https://www.17lands.com/data/site_draft_replay?draft_id=${id}`;
    const r1 = await fetchDraft(ctx, { url: apiUrl });
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain("モックドラフト」タブ");
    expect(counts.lands ?? 0).toBe(0);
    const r2 = await fetchMockDraft(ctx, { url: apiUrl });
    expect(r2.ok).toBe(true);
    expect(last17Path).toContain("/data/site_draft_replay");
  });
});

describe("壊れたモックキャッシュの自己回復", () => {
  test("pool要素が不正なキャッシュは再取得して置き換える", async () => {
    const id = "22222222222222222222222222222222";
    store.set(id, {
      draftId: id,
      picklogText: "",
      pickCount: 0,
      bundleJson: JSON.stringify({
        mock: true,
        expansion: "TRK",
        pool: [{ index: "x" }],
        picklogText: "",
        pickCount: 0,
      }),
    });
    const r = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(false);
    expect(counts.lands).toBe(1);
    expect(r.pool.map((c: any) => c.name)).toEqual(["Card A", "Card B"]);
    const stored = JSON.parse(store.get(id)!.bundleJson!);
    expect(stored.pool[0].index).toBe(0);
    expect(stored.imagesComplete).toBe(true);
  });

  test("JSONとして壊れたキャッシュも再取得する", async () => {
    const id = "33333333333333333333333333333333";
    store.set(id, { draftId: id, picklogText: "", pickCount: 0, bundleJson: "{broken" });
    const r = await fetchMockDraft(ctx, { url: mockUrl(id) });
    expect(r.ok).toBe(true);
    expect(r.pool.length).toBe(2);
  });
});
