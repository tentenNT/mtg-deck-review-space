// 自動判定の検証ハーネス: DBと推論を差し替えて Actions.judgeDraft を実コードで実行する。
import { describe, test, expect, beforeEach } from "bun:test";
import { Actions } from "./actions";
import * as schema from "./schema";

const DRAFT_ID = "0123456789abcdef0123456789abcdef";

// ---- フェイクDB（judgments と reviews の select/insert/update） ----
type JudgmentRow = {
  draftId: string;
  deckIndex: number;
  packetHash: string;
  judgment: string;
  pickReview: string;
  createdAt: Date;
};
type ReviewRow = {
  id: number;
  draftId: string;
  deckIndex: number;
  judgment: string;
  pickReview: string;
  [k: string]: unknown;
};

let judgments = new Map<string, JudgmentRow>();
let reviews: ReviewRow[] = [];
let nextReviewId = 1;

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

function fakeDb() {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: (cond: any) => {
          const m = extractEqPairs(cond);
          if (table === schema.judgments) {
            const hit = judgments.get(`${m.draft_id}:${m.deck_index}`);
            return Promise.resolve(hit ? [{ ...hit }] : []);
          }
          if (table === schema.reviews) {
            return Promise.resolve(
              reviews
                .filter((r) => r.draftId === m.draft_id && r.deckIndex === m.deck_index)
                .map((r) => ({ ...r })),
            );
          }
          return Promise.resolve([]);
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (v: any) => ({
        returning: () => {
          if (table === schema.reviews) {
            const row: ReviewRow = { id: nextReviewId++, ...v };
            reviews.push(row);
            return Promise.resolve([{ ...row }]);
          }
          return Promise.resolve([]);
        },
        onConflictDoUpdate: (conflict: any) => {
          if (table === schema.judgments) {
            const key = `${v.draftId}:${v.deckIndex}`;
            const existing = judgments.get(key);
            judgments.set(
              key,
              existing ? { ...existing, ...conflict.set } : { ...v },
            );
          }
          return Promise.resolve([]);
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (v: any) => ({
        where: (cond: any) => {
          const m = extractEqPairs(cond);
          if (table === schema.reviews) {
            const row = reviews.find((r) => r.id === m.id);
            if (row) Object.assign(row, v);
          }
          return Promise.resolve([]);
        },
      }),
    }),
  };
}

// ---- フェイク推論 ----
let inferenceCalls = 0;
let inferenceFails = false;
let inferenceGate: (() => void) | null = null;

const fakeInference = {
  complete: async () => {
    inferenceCalls += 1;
    if (inferenceGate) await new Promise<void>((r) => { inferenceGate = r; });
    if (inferenceFails) throw new Error("inference failed");
    return {
      judgment: `判定文（生成${inferenceCalls}回目）。`.repeat(12),
      pickReview: `ピックレビュー（生成${inferenceCalls}回目）。`.repeat(12),
    };
  },
};

const ctx: any = {
  db: () => fakeDb(),
  inference: fakeInference,
  invalidateQueries: () => {},
};

const judgeDraft = (Actions as any).judgeDraft.handler as (c: any, a: any) => Promise<any>;

function judgeArgs(overrides: Record<string, unknown> = {}) {
  return {
    draftId: DRAFT_ID,
    deckIndex: 2,
    packet: "判定パケット本文",
    deckText: "Deck\n1 Card A\n",
    record: "6勝3敗",
    picklogText: "P1P1 取: Card A\n",
    pickFlags: "",
    deckSummary: "",
    diffSummary: "",
    reviewDate: "2026-12-21",
    force: false,
    ...overrides,
  };
}

describe("自動判定", () => {
  beforeEach(() => {
    judgments = new Map();
    reviews = [];
    nextReviewId = 1;
    inferenceCalls = 0;
    inferenceFails = false;
    inferenceGate = null;
  });

  test("初回は生成して履歴へ自動保存する", async () => {
    const r = await judgeDraft(ctx, judgeArgs());
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(false);
    expect(inferenceCalls).toBe(1);
    expect(judgments.size).toBe(1);
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.judgment).toBe(r.judgment);
    expect(r.reviewId).toBe(reviews[0]!.id);
  });

  test("再入力では保存済みの判定を返し、生成も履歴追加もしない", async () => {
    await judgeDraft(ctx, judgeArgs());
    const r2 = await judgeDraft(ctx, judgeArgs());
    expect(r2.ok).toBe(true);
    expect(r2.cached).toBe(true);
    expect(inferenceCalls).toBe(1);
    expect(reviews.length).toBe(1);
  });

  test("force のときだけ再生成し、履歴の判定文を更新する", async () => {
    const r1 = await judgeDraft(ctx, judgeArgs());
    const r2 = await judgeDraft(ctx, judgeArgs({ force: true }));
    expect(r2.cached).toBe(false);
    expect(inferenceCalls).toBe(2);
    expect(r2.judgment).not.toBe(r1.judgment);
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.judgment).toBe(r2.judgment);
  });

  test("同時実行は1回の生成にまとまる", async () => {
    let release: (() => void) | null = null;
    inferenceGate = () => {};
    const p1 = judgeDraft(ctx, judgeArgs());
    const p2 = judgeDraft(ctx, judgeArgs());
    // 推論が始まるまで待ってから解放する
    await new Promise((r) => setTimeout(r, 10));
    release = inferenceGate;
    inferenceGate = null;
    release?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(inferenceCalls).toBe(1);
    expect(reviews.length).toBe(1);
  });

  test("生成失敗時は保存せず、再試行で成功する", async () => {
    inferenceFails = true;
    const r1 = await judgeDraft(ctx, judgeArgs());
    expect(r1.ok).toBe(false);
    expect(judgments.size).toBe(0);
    expect(reviews.length).toBe(0);
    inferenceFails = false;
    const r2 = await judgeDraft(ctx, judgeArgs());
    expect(r2.ok).toBe(true);
    expect(judgments.size).toBe(1);
    expect(reviews.length).toBe(1);
  });

  test("デッキが違えば別に判定し、履歴も別件になる", async () => {
    await judgeDraft(ctx, judgeArgs({ deckIndex: 2 }));
    const r = await judgeDraft(ctx, judgeArgs({ deckIndex: 1 }));
    expect(r.cached).toBe(false);
    expect(inferenceCalls).toBe(2);
    expect(reviews.length).toBe(2);
  });
});
