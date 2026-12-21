// mockdeck.ts のテスト（モックドラフトのデッキ構築）。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import {
  buildMockDeckText,
  canJudge,
  EMPTY_BASICS,
  mainTotal,
  type PoolCard,
} from "./mockdeck";

const pool: PoolCard[] = [
  { index: 0, name: "Torbran, Thane of Red Fell", image: "" },
  { index: 1, name: "Planetary Bombardment", image: "" },
  { index: 2, name: "Planetary Bombardment", image: "" },
  { index: 3, name: "Swamp", image: "" },
];

describe("モックデッキ構築", () => {
  test("初期状態は全てメインで、基本地形は0枚", () => {
    const side = new Set<number>();
    expect(mainTotal(pool, side, EMPTY_BASICS)).toBe(4);
    expect(canJudge(pool, side, EMPTY_BASICS)).toBe(false);
  });

  test("デッキリスト形式に組み立てる（同名集約・基本地形・サイド）", () => {
    const side = new Set([3]);
    const text = buildMockDeckText(pool, side, { W: 0, U: 0, B: 0, R: 9, G: 8 });
    expect(text).toContain("Deck\n1 Torbran, Thane of Red Fell\n2 Planetary Bombardment\n9 Mountain\n8 Forest");
    expect(text).toContain("\nSideboard\n1 Swamp");
  });

  test("40枚未満では判定できない。40枚で判定できる", () => {
    const bigPool: PoolCard[] = Array.from({ length: 42 }, (_, i) => ({
      index: i,
      name: `Card ${i}`,
      image: "",
    }));
    const side = new Set(bigPool.slice(23).map((c) => c.index));
    expect(mainTotal(bigPool, side, { W: 0, U: 0, B: 0, R: 9, G: 7 })).toBe(39);
    expect(canJudge(bigPool, side, { W: 0, U: 0, B: 0, R: 9, G: 7 })).toBe(false);
    expect(canJudge(bigPool, side, { W: 0, U: 0, B: 0, R: 9, G: 8 })).toBe(true);
  });
});
