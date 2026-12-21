// mockdeck.ts — モックドラフトのデッキ構築UI用ヘルパー。
// プール（ピックしたカード）とメイン／サイドの割当、基本地形枚数から
// 既存の分析・判定が読めるデッキリスト形式を組み立てる。

export interface PoolCard {
  index: number;
  name: string;
  image: string;
}

export interface Basics {
  W: number;
  U: number;
  B: number;
  R: number;
  G: number;
}

export const BASIC_NAMES: Record<keyof Basics, string> = {
  W: "Plains",
  U: "Island",
  B: "Swamp",
  R: "Mountain",
  G: "Forest",
};

export const EMPTY_BASICS: Basics = { W: 0, U: 0, B: 0, R: 0, G: 0 };

// 基本地形の各色上限。サーバー側の検証（各色最大40）と一致させる。
export const MAX_BASICS_PER_COLOR = 40;

// 基本地形ステッパーの増減。上限・下限で止め、範囲外の状態を作らない。
export function stepBasics(basics: Basics, color: keyof Basics, delta: number): Basics {
  const next = Math.min(MAX_BASICS_PER_COLOR, Math.max(0, basics[color] + delta));
  return { ...basics, [color]: next };
}

export function basicsTotal(basics: Basics): number {
  return basics.W + basics.U + basics.B + basics.R + basics.G;
}

// メインデッキの総枚数（プールのメイン分＋基本地形）。
export function mainTotal(pool: PoolCard[], side: ReadonlySet<number>, basics: Basics): number {
  const mainCards = pool.filter((c) => !side.has(c.index)).length;
  return mainCards + basicsTotal(basics);
}

// 判定可能条件: メインデッキが40枚以上（40枚未満は許可しない）。
export function canJudge(pool: PoolCard[], side: ReadonlySet<number>, basics: Basics): boolean {
  return mainTotal(pool, side, basics) >= 40;
}

function countLines(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts.entries()].map(([name, n]) => `${n} ${name}`);
}

// ---- 構築状態の自動保存 ----
// 状態変更を600ms待ってまとめて保存する。タブ切り替え（アンマウント）や
// 別ドラフト読み込みの直前に flush することで、保存待ちの変更を失わない。
// 保存は直列化し、古い状態が新しい状態を上書きしないようにする。
// 有効化されていない間（読み込み中）と、対象ドラフトが違う状態は保存しない。
//
// 保存失敗は握りつぶさない: 失敗した最新状態を保持し、flush()/dispose() は
// 失敗を reject で伝え、retry() や次の変更で再試行できる。失敗・回復の
// 状態変化は onStatus で画面へ通知する（失敗表示と再試行導線のため）。

export interface DeckSaveState {
  draftId: string;
  sideIndexes: number[];
  basics: Basics;
}

export type AutosaveStatus =
  | { kind: "saved" }
  | { kind: "failed"; error: unknown; state: DeckSaveState };

export interface DeckAutosave {
  // 対象ドラフトを切り替える。切り替え前の保存待ちは先に保存する。
  setActiveDraft: (draftId: string) => void;
  setEnabled: (enabled: boolean) => void;
  // 復元成功したドラフトを「保存してよい対象」として確定し、有効化する。
  markReady: (draftId: string) => void;
  // 別ドラフト読み込み開始: 保存を止め、保存待ち分を保存する（失敗は reject）。
  suspendForFetch: () => Promise<void>;
  // 読み込み失敗時: 復元済みドラフトが表示中のままなら、その自動保存を再開する。
  resumeAfterFetchError: () => void;
  schedule: (state: DeckSaveState) => void;
  // 保存待ちを即時保存する。最新状態の保存に失敗していたら reject する。
  flush: () => Promise<void>;
  // 失敗した最新状態を再試行する。失敗が無ければ何もしない。
  retry: () => Promise<void>;
  // 未保存の変更（保存待ち、または失敗して保持中の最新状態）があるか。
  hasUnsaved: () => boolean;
  dispose: () => Promise<void>;
}

export function createDeckAutosave(
  save: (state: DeckSaveState) => Promise<unknown>,
  delayMs = 600,
  onStatus?: (status: AutosaveStatus) => void,
): DeckAutosave {
  let activeDraftId = "";
  // 復元に成功し、保存を有効化してよいドラフト。読み込み失敗後の再開判定に使う。
  let readyDraftId = "";
  let enabled = false;
  let pending: DeckSaveState | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();
  // 状態の通し番号。新しい状態の保存成功で古い失敗を解消するために使う。
  let latestSeq = 0;
  let failed: { state: DeckSaveState; seq: number; error: unknown } | null = null;

  const appendSave = (state: DeckSaveState, seq: number) => {
    chain = chain.then(async () => {
      try {
        await save(state);
        if (failed && seq >= failed.seq) {
          failed = null;
          onStatus?.({ kind: "saved" });
        }
      } catch (e) {
        if (!failed || seq >= failed.seq) {
          failed = { state, seq, error: e };
          onStatus?.({ kind: "failed", error: e, state });
        }
      }
    });
  };

  const flush = async (): Promise<void> => {
    // 保存の完了を待つ間に新しい変更が来たら、その状態も保存してから終える。
    // flush 完了時点で、完了までに発生した最新の保存対象が保存済みであることを保証する。
    for (;;) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (pending) {
        appendSave(pending, latestSeq);
        pending = null;
      }
      const current = chain;
      await current;
      if (!pending && chain === current) break;
    }
    // 最新状態が未保存（失敗保持中）の場合は失敗を呼び出し側へ伝える。
    if (failed && failed.seq === latestSeq) throw failed.error;
  };

  const setActiveDraft = (draftId: string) => {
    if (pending && pending.draftId !== draftId) {
      appendSave(pending, latestSeq);
      pending = null;
    }
    activeDraftId = draftId;
  };

  return {
    setActiveDraft,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    markReady: (draftId: string) => {
      setActiveDraft(draftId);
      readyDraftId = draftId;
      enabled = true;
    },
    suspendForFetch: async () => {
      enabled = false;
      await flush();
    },
    resumeAfterFetchError: () => {
      // 表示中のドラフトが復元済み（ready）の場合だけ再開する。
      // 未ロード状態や復元失敗状態では有効化しない。
      if (readyDraftId && readyDraftId === activeDraftId) enabled = true;
    },
    schedule: (state: DeckSaveState) => {
      if (!enabled || state.draftId !== activeDraftId) return;
      latestSeq += 1;
      pending = state;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        // タイマー経由の失敗は onStatus で画面へ伝える（ここでは握る）。
        void flush().catch(() => {});
      }, delayMs);
    },
    flush,
    retry: async () => {
      // より新しい保存待ちがある場合はそちらを保存する（成功すれば古い失敗も解消する）。
      if (pending) {
        await flush();
        return;
      }
      if (!failed) return;
      const { state, seq } = failed;
      appendSave(state, seq);
      // 再試行の完了待ちの間に来た新しい変更も含めて保存し、失敗は伝える。
      await flush();
    },
    hasUnsaved: () => pending !== null || failed !== null,
    dispose: flush,
  };
}

// 既存形式のデッキリスト（Deck / Sideboard）を組み立てる。
export function buildMockDeckText(
  pool: PoolCard[],
  side: ReadonlySet<number>,
  basics: Basics,
): string {
  const mainNames = pool.filter((c) => !side.has(c.index)).map((c) => c.name);
  const sideNames = pool.filter((c) => side.has(c.index)).map((c) => c.name);
  const lines = ["Deck", ...countLines(mainNames)];
  for (const color of ["W", "U", "B", "R", "G"] as (keyof Basics)[]) {
    const n = basics[color];
    if (n > 0) lines.push(`${n} ${BASIC_NAMES[color]}`);
  }
  if (sideNames.length) {
    lines.push("", "Sideboard", ...countLines(sideNames));
  }
  return lines.join("\n") + "\n";
}
