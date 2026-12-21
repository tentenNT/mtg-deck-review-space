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
    const images = await fetchScryfallImages("TRK", fakeFetch);
    expect(images.get("Torbran, Thane of Red Fell")).toBe("https://example/ja.webp");
    expect(images.get("Moopsy")).toBe("https://example/moopsy-en.webp");
  });

  test("Scryfall取得に失敗しても空の対応表で続行する", async () => {
    const failingFetch = (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    const images = await fetchScryfallImages("TRK", failingFetch);
    expect(images.size).toBe(0);
  });
});
