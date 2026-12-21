// mockdeck.ts のテスト（モックドラフトのデッキ構築）。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import {
  buildMockDeckText,
  canJudge,
  createDeckAutosave,
  EMPTY_BASICS,
  mainTotal,
  MAX_BASICS_PER_COLOR,
  stepBasics,
  type AutosaveStatus,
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

  test("同名2枚のうち1枚だけサイドへ移せる", () => {
    // Planetary Bombardment は index 1 と 2 の2枚。1枚だけサイドへ移す。
    const side = new Set([1]);
    const text = buildMockDeckText(pool, side, EMPTY_BASICS);
    expect(text).toContain("Deck\n1 Torbran, Thane of Red Fell\n1 Planetary Bombardment\n1 Swamp");
    expect(text).toContain("\nSideboard\n1 Planetary Bombardment");
    expect(mainTotal(pool, side, EMPTY_BASICS)).toBe(3);
  });

  test("基本地形ステッパーは各色40枚で止まり、0未満にもならない", () => {
    expect(MAX_BASICS_PER_COLOR).toBe(40);
    const atMax = { ...EMPTY_BASICS, R: 40 };
    expect(stepBasics(atMax, "R", 1).R).toBe(40);
    expect(stepBasics({ ...EMPTY_BASICS, R: 39 }, "R", 1).R).toBe(40);
    expect(stepBasics(EMPTY_BASICS, "G", -1).G).toBe(0);
    expect(stepBasics({ ...EMPTY_BASICS, G: 1 }, "G", -1).G).toBe(0);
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

  test("保存失敗は flush で検知でき、失敗した最新状態を再試行で保存できる", async () => {
    const saved: DeckSaveState[] = [];
    const statuses: AutosaveStatus[] = [];
    let failNext = true;
    const autosave = createDeckAutosave(
      async (s) => {
        if (failNext) {
          failNext = false;
          throw new Error("save failed");
        }
        saved.push(s);
      },
      10,
      (st) => statuses.push(st),
    );
    autosave.markReady("draft-a");
    autosave.schedule({ draftId: "draft-a", sideIndexes: [2], basics: { ...EMPTY_BASICS, R: 9 } });
    await expect(autosave.flush()).rejects.toThrow("save failed");
    expect(autosave.hasUnsaved()).toBe(true);
    expect(statuses.map((s) => s.kind)).toEqual(["failed"]);
    expect(saved.length).toBe(0);

    await autosave.retry();
    expect(saved.length).toBe(1);
    expect(saved[0]!.sideIndexes).toEqual([2]);
    expect(autosave.hasUnsaved()).toBe(false);
    expect(statuses.map((s) => s.kind)).toEqual(["failed", "saved"]);
  });

  test("タイマー保存の失敗後、次の変更で新しい状態が保存され失敗が解消する", async () => {
    const saved: DeckSaveState[] = [];
    let failing = true;
    const autosave = createDeckAutosave(async (s) => {
      if (failing) throw new Error("down");
      saved.push(s);
    }, 10);
    autosave.markReady("draft-a");
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1], basics: EMPTY_BASICS });
    await sleep(30); // タイマーで保存を試みて失敗する
    expect(autosave.hasUnsaved()).toBe(true);
    failing = false;
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1, 3], basics: EMPTY_BASICS });
    await autosave.flush(); // 新しい状態の成功で失敗が解消し、reject しない
    expect(saved.map((s) => s.sideIndexes)).toEqual([[1, 3]]);
    expect(autosave.hasUnsaved()).toBe(false);
  });

  test("dispose でも保存失敗が検知できる", async () => {
    const autosave = createDeckAutosave(async () => {
      throw new Error("down");
    }, 10);
    autosave.markReady("draft-a");
    autosave.schedule({ draftId: "draft-a", sideIndexes: [0], basics: EMPTY_BASICS });
    await expect(autosave.dispose()).rejects.toThrow("down");
    expect(autosave.hasUnsaved()).toBe(true);
  });

  test("flush実行中に新しい変更が来たら、その保存完了まで待つ", async () => {
    const saved: DeckSaveState[] = [];
    let releaseFirst!: () => void;
    let first = true;
    const autosave = createDeckAutosave(async (s) => {
      if (first) {
        first = false;
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
        throw new Error("A failed");
      }
      saved.push(s);
    }, 1000); // タイマーでは保存されない長さにし、flush の保証だけを見る
    autosave.markReady("draft-a");
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1], basics: EMPTY_BASICS });
    const flushing = autosave.flush();
    await sleep(5); // 状態Aの保存が始まるのを待つ
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1, 2], basics: EMPTY_BASICS });
    releaseFirst(); // Aの保存を失敗させる
    await flushing; // Bの保存成功で解決する（Aの失敗だけでは解決しない）
    expect(saved.map((s) => s.sideIndexes)).toEqual([[1, 2]]);
    expect(autosave.hasUnsaved()).toBe(false);
  });

  test("flush実行中に来た新しい変更の保存も失敗したら flush が失敗を通知する", async () => {
    const saved: DeckSaveState[] = [];
    let releaseFirst!: () => void;
    let calls = 0;
    const autosave = createDeckAutosave(async (s) => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
        throw new Error("A failed");
      }
      if (calls === 2) throw new Error("B failed");
      saved.push(s);
    }, 1000);
    autosave.markReady("draft-a");
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1], basics: EMPTY_BASICS });
    const flushing = autosave.flush();
    await sleep(5);
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1, 2], basics: EMPTY_BASICS });
    releaseFirst();
    await expect(flushing).rejects.toThrow("B failed");
    expect(autosave.hasUnsaved()).toBe(true);
    // 失敗した最新状態（B）は保持され、再試行で保存できる
    await autosave.retry();
    expect(saved.map((s) => s.sideIndexes)).toEqual([[1, 2]]);
    expect(autosave.hasUnsaved()).toBe(false);
  });

  test("取得エラー後は復元済みドラフトの自動保存だけが再開する", async () => {
    const saved: DeckSaveState[] = [];
    const autosave = createDeckAutosave(async (s) => {
      saved.push(s);
    }, 10);
    // 未ロード状態: 再開しても保存されない
    autosave.resumeAfterFetchError();
    autosave.schedule({ draftId: "draft-a", sideIndexes: [1], basics: EMPTY_BASICS });
    await sleep(20);
    expect(saved.length).toBe(0);

    // 復元済みドラフト表示中: 読み込み開始で止め、取得エラーで再開する
    autosave.markReady("draft-a");
    await autosave.suspendForFetch();
    autosave.resumeAfterFetchError();
    autosave.schedule({ draftId: "draft-a", sideIndexes: [2], basics: EMPTY_BASICS });
    await autosave.flush();
    expect(saved.map((s) => s.sideIndexes)).toEqual([[2]]);

    // 対象が別ドラフトへ切り替わっていたら再開しない
    await autosave.suspendForFetch();
    autosave.setActiveDraft("draft-b");
    autosave.resumeAfterFetchError();
    autosave.schedule({ draftId: "draft-b", sideIndexes: [3], basics: EMPTY_BASICS });
    await sleep(20);
    expect(saved.length).toBe(1);
  });
});
