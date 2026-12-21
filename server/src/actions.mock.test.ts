// actions.ts のモックドラフト変換テスト。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import { fetchScryfallImages, mockBundleFromJson } from "./actions";

const mockJson = {
  expansion: "TRK",
  picks: [
    {
      pack_number: 0,
      pick_number: 1,
      pick: { name: "Planetary Bombardment" },
      available: [{ name: "Planetary Bombardment" }, { name: "Moopsy" }],
    },
    {
      pack_number: 0,
      pick_number: 0,
      pick: { name: "Torbran, Thane of Red Fell" },
      available: [{ name: "Captain Benjamin Sisko" }, { name: "Torbran, Thane of Red Fell" }],
    },
  ],
};

describe("モックドラフト変換", () => {
  test("プールをピック順に並べ、ピックログへ変換する", () => {
    const images = new Map([["Torbran, Thane of Red Fell", "https://example/ja.webp"]]);
    const bundle = mockBundleFromJson(mockJson, images);
    expect(bundle).not.toBeNull();
    expect(bundle!.expansion).toBe("TRK");
    expect(bundle!.pool.map((c) => c.name)).toEqual([
      "Torbran, Thane of Red Fell",
      "Planetary Bombardment",
    ]);
    expect(bundle!.pool[0]!.image).toBe("https://example/ja.webp");
    expect(bundle!.pool[1]!.image).toBe("");
    expect(bundle!.picklogText).toContain("P1P1 取: Torbran, Thane of Red Fell");
    expect(bundle!.picklogText).toContain("流: Captain Benjamin Sisko");
    expect(bundle!.pickCount).toBe(2);
  });

  test("ピックが無いJSONはnull", () => {
    expect(mockBundleFromJson({ expansion: "TRK", picks: [] }, new Map())).toBeNull();
  });

  test("画像は日本語版を優先し、無いカードは英語版を使う", async () => {
    const fakeFetch = (async (url: string) => {
      const isJa = decodeURIComponent(url).includes("lang:ja");
      const data = isJa
        ? [{ name: "Torbran, Thane of Red Fell", image_uris: { normal: "https://example/ja.webp" } }]
        : [
            { name: "Torbran, Thane of Red Fell", image_uris: { normal: "https://example/en.webp" } },
            { name: "Moopsy", image_uris: { normal: "https://example/moopsy-en.webp" } },
          ];
      return { ok: true, json: async () => ({ data, has_more: false }) };
    }) as unknown as typeof fetch;
    const { images, complete } = await fetchScryfallImages("TRK", fakeFetch);
    expect(images.get("Torbran, Thane of Red Fell")).toBe("https://example/ja.webp");
    expect(images.get("Moopsy")).toBe("https://example/moopsy-en.webp");
    expect(complete).toBe(true);
  });

  test("TRKでは同梱セットSDSのカード画像も取得する", async () => {
    const fakeFetch = (async (url: string) => {
      const decoded = decodeURIComponent(url);
      const isJa = decoded.includes("lang:ja");
      const isSds = decoded.includes("set:sds");
      const data = isSds
        ? [
            {
              name: "Torbran, Thane of Red Fell",
              set: "sds",
              image_uris: {
                normal: isJa
                  ? "https://example/sds-ja.webp"
                  : "https://example/sds-en.webp",
              },
            },
          ]
        : [
            {
              name: "Planetary Bombardment",
              set: "trk",
              image_uris: {
                normal: isJa
                  ? "https://example/trk-ja.webp"
                  : "https://example/trk-en.webp",
              },
            },
          ];
      return { ok: true, status: 200, json: async () => ({ data, has_more: false }) };
    }) as unknown as typeof fetch;
    const { images, complete, absent } = await fetchScryfallImages("TRK", fakeFetch, [
      "Torbran, Thane of Red Fell",
    ]);
    expect(images.get("Torbran, Thane of Red Fell")).toBe("https://example/sds-ja.webp");
    expect(complete).toBe(true);
    expect(absent).toEqual([]);
  });

  test("セット検索で見つからないカードは名前検索で同梱セット印刷を優先する", async () => {
    const fakeFetch = (async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes('!"Torbran, Thane of Red Fell"')) {
        const isJa = decoded.includes("lang:ja");
        const data = isJa
          ? [
              {
                name: "Torbran, Thane of Red Fell",
                set: "eld",
                released_at: "2019-10-04",
                image_uris: { normal: "https://example/eld-ja.webp" },
              },
              {
                name: "Torbran, Thane of Red Fell",
                set: "sds",
                released_at: "2026-11-13",
                image_uris: { normal: "https://example/sds-ja.webp" },
              },
            ]
          : [
              {
                name: "Torbran, Thane of Red Fell",
                set: "sds",
                released_at: "2026-11-13",
                image_uris: { normal: "https://example/sds-en.webp" },
              },
            ];
        return { ok: true, status: 200, json: async () => ({ data, has_more: false }) };
      }
      return { ok: true, status: 200, json: async () => ({ data: [], has_more: false }) };
    }) as unknown as typeof fetch;
    const { images, complete, absent } = await fetchScryfallImages("TRK", fakeFetch, [
      "Torbran, Thane of Red Fell",
    ]);
    expect(images.get("Torbran, Thane of Red Fell")).toBe("https://example/sds-ja.webp");
    expect(complete).toBe(true);
    expect(absent).toEqual([]);
  });

  test("名前検索でも見つからないカードは absent として確定する", async () => {
    const fakeFetch = (async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes('!"Ghost Card"')) {
        return {
          ok: false,
          status: 404,
          json: async () => ({ object: "error", code: "not_found" }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [], has_more: false }) };
    }) as unknown as typeof fetch;
    const { images, complete, absent } = await fetchScryfallImages("TRK", fakeFetch, [
      "Ghost Card",
    ]);
    expect(images.has("Ghost Card")).toBe(false);
    expect(absent).toEqual(["Ghost Card"]);
    expect(complete).toBe(true);
  });

  test("名前フォールバックで日本語版だけ失敗した場合は英語版を使い、不完全として伝える", async () => {
    const fakeFetch = (async (url: string) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes('!"Torbran, Thane of Red Fell"')) {
        if (decoded.includes("lang:ja")) throw new Error("ja name search down");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                name: "Torbran, Thane of Red Fell",
                set: "sds",
                released_at: "2026-11-13",
                image_uris: { normal: "https://example/sds-en.webp" },
              },
            ],
            has_more: false,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [], has_more: false }) };
    }) as unknown as typeof fetch;
    const { images, complete, absent } = await fetchScryfallImages("TRK", fakeFetch, [
      "Torbran, Thane of Red Fell",
    ]);
    expect(images.get("Torbran, Thane of Red Fell")).toBe("https://example/sds-en.webp");
    expect(complete).toBe(false);
    expect(absent).toEqual([]);
  });

  test("セット検索で429を受け取ったら後続のScryfallリクエストを止める", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return {
        ok: false,
        status: 429,
        headers: { get: () => null },
        json: async () => ({}),
      };
    }) as unknown as typeof fetch;
    const { images, complete, absent } = await fetchScryfallImages(
      "TRK",
      fakeFetch,
      ["Torbran, Thane of Red Fell"],
      {
        minIntervalMs: 0,
        rateState: { lastStartedAt: null, chain: Promise.resolve() },
      },
    );
    expect(calls).toBe(1);
    expect(images.size).toBe(0);
    expect(complete).toBe(false);
    expect(absent).toEqual([]);
  });

  test("名前検索で429を受け取ったら英語版検索へ進まず、absentにもしない", async () => {
    let calls = 0;
    const fakeFetch = (async (url: string) => {
      calls++;
      const decoded = decodeURIComponent(url);
      if (decoded.includes('!"Torbran, Thane of Red Fell"')) {
        return {
          ok: false,
          status: 429,
          headers: { get: () => null },
          json: async () => ({}),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [], has_more: false }) };
    }) as unknown as typeof fetch;
    const { complete, absent } = await fetchScryfallImages(
      "TRK",
      fakeFetch,
      ["Torbran, Thane of Red Fell"],
      {
        minIntervalMs: 0,
        rateState: { lastStartedAt: null, chain: Promise.resolve() },
      },
    );
    // セット検索4件（TRK/SDS × ja/en）＋名前検索の日本語版1件で止まる。
    expect(calls).toBe(5);
    expect(complete).toBe(false);
    expect(absent).toEqual([]);
  });

  test("リクエスト間隔の制御がセット検索と名前検索の両方に適用され、名前検索はまとめて行う", async () => {
    let calls = 0;
    let current = 0;
    const sleeps: number[] = [];
    const fakeFetch = (async (url: string) => {
      calls++;
      const decoded = decodeURIComponent(url);
      if (decoded.includes('!"Card A"')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: ["Card A", "Card B", "Card C"].map((name) => ({
              name,
              set: "trk",
              released_at: "2026-11-13",
              image_uris: { normal: `https://example/${name.replace(" ", "-")}-ja.webp` },
            })),
            has_more: false,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [], has_more: false }) };
    }) as unknown as typeof fetch;
    const { images, complete, absent } = await fetchScryfallImages(
      "TRK",
      fakeFetch,
      ["Card A", "Card B", "Card C"],
      {
        minIntervalMs: 100,
        now: () => current,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          current += ms;
        },
        rateState: { lastStartedAt: null, chain: Promise.resolve() },
      },
    );
    // セット検索4件＋3カード分の名前検索1件。カードごとの検索にはならない。
    expect(calls).toBe(5);
    expect(sleeps).toEqual([100, 100, 100, 100]);
    expect(images.get("Card A")).toBe("https://example/Card-A-ja.webp");
    expect(images.get("Card B")).toBe("https://example/Card-B-ja.webp");
    expect(images.get("Card C")).toBe("https://example/Card-C-ja.webp");
    expect(complete).toBe(true);
    expect(absent).toEqual([]);
  });

  test("429のRetry-After期間中は追加リクエストをせず、期間後は再試行できる", async () => {
    let calls = 0;
    let current = 0;
    const rateState = { lastStartedAt: null, chain: Promise.resolve() };
    const options = {
      minIntervalMs: 100,
      now: () => current,
      sleep: async (ms: number) => {
        current += ms;
      },
      rateState,
    };
    const fakeFetch = (async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 429,
          headers: {
            get: (name: string) => (name.toLowerCase() === "retry-after" ? "2" : null),
          },
          json: async () => ({}),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [], has_more: false }) };
    }) as unknown as typeof fetch;

    const first = await fetchScryfallImages("TRK", fakeFetch, ["Ghost Card"], options);
    expect(calls).toBe(1);
    expect(first.complete).toBe(false);
    expect(first.absent).toEqual([]);

    const second = await fetchScryfallImages("TRK", fakeFetch, ["Ghost Card"], options);
    expect(calls).toBe(1);
    expect(second.complete).toBe(false);
    expect(second.absent).toEqual([]);

    current = 2000;
    const third = await fetchScryfallImages("TRK", fakeFetch, ["Ghost Card"], options);
    expect(calls).toBe(7);
    expect(third.complete).toBe(true);
    expect(third.absent).toEqual(["Ghost Card"]);
  });

  test("Scryfall取得に失敗しても空の対応表で続行し、不完全として伝える", async () => {
    const failingFetch = (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    const { images, complete } = await fetchScryfallImages("TRK", failingFetch);
    expect(images.size).toBe(0);
    expect(complete).toBe(false);
  });

  test("日本語版取得が例外でも英語版取得は止まらない", async () => {
    const fakeFetch = (async (url: string) => {
      const isJa = decodeURIComponent(url).includes("lang:ja");
      if (isJa) throw new Error("ja network down");
      return {
        ok: true,
        json: async () => ({
          data: [{ name: "Card A", image_uris: { normal: "https://example/en-a.webp" } }],
          has_more: false,
        }),
      };
    }) as unknown as typeof fetch;
    const { images, complete } = await fetchScryfallImages("TRK", fakeFetch);
    expect(images.get("Card A")).toBe("https://example/en-a.webp");
    expect(complete).toBe(false);
  });

  test("HTTPエラーや次ページ欠落は不完全として伝える", async () => {
    const http500 = (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch;
    expect((await fetchScryfallImages("TRK", http500)).complete).toBe(false);
    const noNextPage = (async () => ({
      ok: true,
      json: async () => ({ data: [], has_more: true }),
    })) as unknown as typeof fetch;
    expect((await fetchScryfallImages("TRK", noNextPage)).complete).toBe(false);
  });

  test("両面カードは card_faces 側の画像を読む", async () => {
    const fakeFetch = (async () => ({
      ok: true,
      json: async () => ({
        data: [
          {
            name: "Front Face // Back Face",
            layout: "transform",
            card_faces: [
              { name: "Front Face", image_uris: { normal: "https://example/front.webp" } },
              { name: "Back Face", image_uris: { normal: "https://example/back.webp" } },
            ],
          },
        ],
        has_more: false,
      }),
    })) as unknown as typeof fetch;
    const { images } = await fetchScryfallImages("TRK", fakeFetch);
    expect(images.get("Front Face // Back Face")).toBe("https://example/front.webp");
    expect(images.get("Front Face")).toBe("https://example/front.webp");
    expect(images.get("Back Face")).toBe("https://example/back.webp");
  });

  test("画像取得の完全性がバンドルへ記録される", () => {
    const bundle = mockBundleFromJson(mockJson, new Map(), true);
    expect(bundle!.kind).toBe("mock");
    expect(bundle!.imagesComplete).toBe(true);
    expect(bundle!.imagesAbsent).toEqual([]);
    expect(mockBundleFromJson(mockJson, new Map())!.imagesComplete).toBe(false);
    const absentBundle = mockBundleFromJson(mockJson, new Map(), true, [
      "Planetary Bombardment",
      "Not In Pool",
    ]);
    expect(absentBundle!.imagesAbsent).toEqual(["Planetary Bombardment"]);
  });
});
