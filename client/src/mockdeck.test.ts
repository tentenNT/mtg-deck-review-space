// mockdeck.ts のテスト（モックドラフトのデッキ構築）。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import {
  buildMockDeckText,
  canJudge,
  createDeckAutosave,
  EMPTY_BASICS,
  mainTotal,
  type DeckSaveState,
  type PoolCard,
} from "./mockdeck";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

describe("構築状態の自動保存", () => {
  test("保存待ちの状態でアンマウント（dispose）しても最後の変更が保存される", async () => {
    const saved: DeckSaveState[] = [];
    const autosave = createDeckAutosave(async (s) => {
      saved.push(s);
    }, 50);
    autosave.setActiveDraft("draft-a");
    autosave.setEnabled(true);
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1], basics: EMPTY_BASICS });
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1, 2], basics: { ...EMPTY_BASICS, R: 9 } });
    // 600ms（ここでは50ms）の待ち時間の途中でアンマウント相当のdispose
    await autosave.dispose();
    expect(saved.length).toBe(1);
    expect(saved[0]!.sideIndexes).toEqual([1, 2]);
    expect(saved[0]!.basics.R).toBe(9);
  });

  test("別ドラフト読み込み中は旧状態が新しいdraftIdへ保存されない", async () => {
    const saved: DeckSaveState[] = [];
    const autosave = createDeckAutosave(async (s) => {
      saved.push(s);
    }, 10);
    autosave.setActiveDraft("draft-a");
    autosave.setEnabled(true);
    autosave.schedule({ draftId: "draft-a", sideIndexes: [3], basics: EMPTY_BASICS });
    // 別ドラフト読み込み開始: 保存を止め、待ち分は旧ドラフトへ保存してから切り替える
    autosave.setEnabled(false);
    await autosave.flush();
    autosave.setActiveDraft("draft-b");
    // 読み込み中に旧状態がスケジュールされても保存されない
    autosave.schedule({ draftId: "draft-a", sideIndexes: [3, 4], basics: EMPTY_BASICS });
    autosave.schedule({ draftId: "draft-b", sideIndexes: [3, 4], basics: EMPTY_BASICS });
    await sleep(30);
    // 復元完了後に有効化し、新ドラフトの状態だけ保存される
    autosave.setEnabled(true);
    autosave.schedule({ draftId: "draft-b", sideIndexes: [5], basics: { ...EMPTY_BASICS, G: 8 } });
    await autosave.flush();
    expect(saved.map((s) => s.draftId)).toEqual(["draft-a", "draft-b"]);
    expect(saved[0]!.sideIndexes).toEqual([3]);
    expect(saved[1]!.sideIndexes).toEqual([5]);
  });

  test("保存は直列化され、古い状態が新しい状態を上書きしない", async () => {
    const saved: DeckSaveState[] = [];
    let releaseFirst: (() => void) | null = null;
    const autosave = createDeckAutosave(async (s) => {
      if (saved.length === 0) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      saved.push(s);
    }, 10);
    autosave.setActiveDraft("draft-a");
    autosave.setEnabled(true);
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1], basics: EMPTY_BASICS });
    const flushing = autosave.flush();
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1, 2], basics: EMPTY_BASICS });
    await sleep(20);
    releaseFirst!();
    await flushing;
    await autosave.flush();
    expect(saved.map((s) => s.sideIndexes)).toEqual([[1], [1, 2]]);
  });
});
