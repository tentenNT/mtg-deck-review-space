// 自動判定の検証ハーネス: DBと推論を差し替えて Actions.judgeDraft を実コードで実行する。
// フェイクDBは、judgments の主張（state遷移）と reviews の部分一意インデックス
// （draft_id <> '' のときだけ (draft_id, deck_index) が一意）の意味まで再現する。
import { describe, test, expect, beforeEach } from "bun:test";
import { Actions, mainCardCount, packetHashOf } from "./actions";
import * as schema from "./schema";

const DRAFT_ID = "0123456789abcdef0123456789abcdef";

// ---- フェイクDB ----
type JudgmentRow = {
  draftId: string;
  deckIndex: number;
  state: string;
  generation: number;
  packetHash: string;
  packet?: string | null;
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

const COLUMN_TO_FIELD: Record<string, string> = {
  draft_id: "draftId",
  deck_index: "deckIndex",
  state: "state",
  generation: "generation",
  created_at: "createdAt",
  id: "id",
};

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

function matches(row: Record<string, any>, pairs: Record<string, unknown>): boolean {
  for (const [col, value] of Object.entries(pairs)) {
    const field = COLUMN_TO_FIELD[col];
    if (!field) continue;
    const actual = row[field];
    if (actual instanceof Date || value instanceof Date) {
      if (!(actual instanceof Date) || !(value instanceof Date)) return false;
      if (actual.getTime() !== value.getTime()) return false;
    } else if (actual !== value) {
      return false;
    }
  }
  return true;
}

// 競合の割り込みを再現するためのフック（一度だけ発火する）。
let onJudgmentCompleted: (() => Promise<void>) | null = null;
let onJudgmentRead: (() => Promise<void>) | null = null;

// sql テンプレートからパラメータだけを順に取り出す（フェイクの run 用）。
function collectSqlParams(node: any, out: any[] = []): any[] {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const x of node) collectSqlParams(x, out);
    return out;
  }
  if (typeof node === "object") {
    if (Array.isArray(node.queryChunks)) return collectSqlParams(node.queryChunks, out);
    // StringChunk（SQL本文の断片）はパラメータではない
    if (Array.isArray(node.value) && node.value.every((x: any) => typeof x === "string")) return out;
    if ("value" in node) { out.push(node.value); return out; }
    out.push(node);
    return out;
  }
  out.push(node);
  return out;
}

function fakeDb() {
  return {
    select: () => ({
      from: (table: unknown) => ({
        orderBy: async () => {
          if (table === schema.reviews) return [...reviews].sort((a, b) => b.id - a.id).map((r) => ({ ...r }));
          if (table === schema.judgments) return [...judgments.values()].map((r) => ({ ...r }));
          return [];
        },
        then: (resolve: (x: any[]) => void) => {
          const rows =
            table === schema.judgments
              ? [...judgments.values()].map((r) => ({ ...r }))
              : table === schema.reviews
                ? reviews.map((r) => ({ ...r }))
                : [];
          resolve(rows);
        },
        where: (cond: any) => {
          const m = extractEqPairs(cond);
          const compute = async (): Promise<any[]> => {
            if (table === schema.judgments) {
              const rows = [...judgments.values()].filter((r) => matches(r, m)).map((r) => ({ ...r }));
              if (onJudgmentRead) {
                const h = onJudgmentRead;
                onJudgmentRead = null;
                await h();
              }
              return rows;
            }
            if (table === schema.reviews) {
              return reviews.filter((r) => matches(r, m)).map((r) => ({ ...r }));
            }
            if (table === schema.meta) return [{ key: "seeded_v1", value: "1" }];
            return [];
          };
          const p = compute();
          return {
            then: (resolve: (x: any[]) => void, reject?: (e: any) => void) => p.then(resolve, reject),
            limit: (n: number) => p.then((rows) => rows.slice(0, n)),
          };
        },
      }),
    }),
    // 世代ガード付きUPSERT（syncReviewForJudgment の生SQL）を解釈する。
    // パラメータ順: 挿入値12件（末尾は created_at のミリ秒）、ガード4件
    // （draftId, deckIndex, generation, createdAtMs）、更新側ガード4件（同値）。
    run: async (sqlObj: any) => {
      const params = collectSqlParams(sqlObj);
      const [draftId, deckIndex, reviewDate, record, deckText, judgment, pickReview,
        picklogText, pickFlags, deckSummary, diffSummary, createdAtMs,
        gDraftId, gDeckIndex, gGeneration, gCreatedAtMs] = params;
      // reviews.created_at は NOT NULL・DB側既定値なし。生SQLで省略すると
      // 実DBでは制約違反になるため、フェイクでも同じ失敗を再現する。
      if (typeof createdAtMs !== "number") {
        throw new Error("NOT NULL constraint failed: reviews.created_at");
      }
      const jrow = judgments.get(`${gDraftId}:${gDeckIndex}`);
      const guardOk = !!jrow && jrow.generation === gGeneration && jrow.createdAt.getTime() === gCreatedAtMs;
      // 実ドライバー（libsql）の ResultSet と同じ形で返す
      const resultSet = (rowsAffected: number) => ({
        columns: [] as string[],
        columnTypes: [] as string[],
        rows: [] as any[],
        rowsAffected,
        lastInsertRowid: undefined,
      });
      if (!guardOk) return resultSet(0);
      const existing = reviews.find((r) => r.draftId === draftId && r.deckIndex === deckIndex);
      const values = { draftId, deckIndex, reviewDate, record, deckText, judgment, pickReview, picklogText, pickFlags, deckSummary, diffSummary };
      if (existing) Object.assign(existing, values);
      else reviews.push({ id: nextReviewId++, createdAt: new Date(createdAtMs), ...values });
      return resultSet(1);
    },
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
        onConflictDoNothing: () => ({
          returning: () => {
            if (table === schema.judgments) {
              const key = `${v.draftId}:${v.deckIndex}`;
              if (judgments.has(key)) return Promise.resolve([]);
              judgments.set(key, { ...v });
              return Promise.resolve([{ ...v }]);
            }
            return Promise.resolve([]);
          },
        }),
        onConflictDoUpdate: (conflict: any) => ({
          returning: () => {
            if (table === schema.reviews) {
              // 部分一意インデックス: draft_id <> '' のときだけ競合する
              const existing =
                v.draftId !== ""
                  ? reviews.find((r) => r.draftId === v.draftId && r.deckIndex === v.deckIndex)
                  : undefined;
              if (existing) {
                Object.assign(existing, conflict.set);
                return Promise.resolve([{ ...existing }]);
              }
              const row: ReviewRow = { id: nextReviewId++, ...v };
              reviews.push(row);
              return Promise.resolve([{ ...row }]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (v: any) => ({
        where: (cond: any) => {
          const m = extractEqPairs(cond);
          const apply = (): any[] => {
            const out: any[] = [];
            if (table === schema.judgments) {
              for (const row of judgments.values()) {
                if (matches(row, m)) { Object.assign(row, v); out.push({ ...row }); }
              }
            } else if (table === schema.reviews) {
              for (const row of reviews) {
                if (matches(row, m)) { Object.assign(row, v); out.push({ ...row }); }
              }
            }
            return out;
          };
          return {
            returning: async () => {
              const out = apply();
              if (table === schema.judgments && v.state === "done" && out.length > 0 && onJudgmentCompleted) {
                const h = onJudgmentCompleted;
                onJudgmentCompleted = null;
                await h();
              }
              return out;
            },
            then: (resolve: (x: any[]) => void) => resolve(apply()),
          };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (cond: any) => {
        const m = extractEqPairs(cond);
        if (table === schema.judgments) {
          for (const [key, row] of judgments) {
            if (matches(row, m)) judgments.delete(key);
          }
        }
        return Promise.resolve([]);
      },
    }),
  };
}

// ---- フェイク推論 ----
let inferenceCalls = 0;
let inferenceFails = false;
let inferenceRelease: (() => void) | null = null;
let inferenceGated = false;
let inferenceSameText = false;

const fakeInference = {
  complete: async () => {
    inferenceCalls += 1;
    if (inferenceGated) {
      await new Promise<void>((r) => { inferenceRelease = r; });
    }
    if (inferenceFails) throw new Error("inference failed");
    if (inferenceSameText) {
      return {
        judgment: "判定文（毎回同じ文）。".repeat(12),
        pickReview: "ピックレビュー（毎回同じ文）。".repeat(12),
      };
    }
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
    // サーバー側の40枚下限チェックを通る、妥当な枚数のデッキにする
    deckText: "Deck\n40 Card A\n",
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
    inferenceRelease = null;
    inferenceGated = false;
    inferenceSameText = false;
    onJudgmentCompleted = null;
    onJudgmentRead = null;
  });

  test("40枚未満のデッキはサーバー側で拒否し、生成も保存もしない", async () => {
    const r = await judgeDraft(ctx, judgeArgs({ deckText: "Deck\n39 Card A\n" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("40枚未満");
    expect(r.error).toContain("39枚");
    expect(inferenceCalls).toBe(0);
    expect(judgments.size).toBe(0);
    expect(reviews.length).toBe(0);
  });

  test("メイン枚数はサイドボードを数えない", () => {
    expect(mainCardCount("Deck\n23 Card A\n17 Mountain\n\nSideboard\n15 Card B\n")).toBe(40);
    expect(mainCardCount("Deck\n39 Card A\n\nSideboard\n1 Card B\n")).toBe(39);
    expect(mainCardCount("Deck\n")).toBe(0);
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

  test("同一プロセス内の同時実行は1回の生成にまとまる", async () => {
    inferenceGated = true;
    const p1 = judgeDraft(ctx, judgeArgs());
    const p2 = judgeDraft(ctx, judgeArgs());
    await new Promise((r) => setTimeout(r, 20));
    inferenceRelease?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(inferenceCalls).toBe(1);
    expect(reviews.length).toBe(1);
  });

  test("別ワーカー（別モジュール）の同時実行でも推論は1回、履歴は1件", async () => {
    // 同一モジュールの in-flight 共有を避けるため、別モジュールとして読み直す。
    // DBと推論は共有するので、DB主張だけが排他を担う。
    const modB = await import("./actions?workerB" as any);
    const judgeDraftB = (modB as any).Actions.judgeDraft.handler as typeof judgeDraft;
    inferenceGated = true;
    const pA = judgeDraft(ctx, judgeArgs());
    const pB = judgeDraftB(ctx, judgeArgs());
    await new Promise((r) => setTimeout(r, 50));
    inferenceRelease?.();
    const [rA, rB] = await Promise.all([pA, pB]);
    expect(rA.ok).toBe(true);
    expect(rB.ok).toBe(true);
    expect(inferenceCalls).toBe(1);
    expect(judgments.size).toBe(1);
    expect(reviews.length).toBe(1);
    expect([rA.cached, rB.cached].sort()).toEqual([false, true]);
    expect(rA.judgment).toBe(rB.judgment);
  });

  test("生成中（新しい主張）の間は待って保存済みの判定を返す", async () => {
    judgments.set(`${DRAFT_ID}:2`, {
      draftId: DRAFT_ID,
      deckIndex: 2,
      state: "generating",
      generation: 0,
      packetHash: "",
      judgment: "",
      pickReview: "",
      createdAt: new Date(),
    });
    setTimeout(() => {
      const row = judgments.get(`${DRAFT_ID}:2`)!;
      row.state = "done";
      // 実コードの完了書き込みと同様、材料のハッシュも揃える
      row.packetHash = packetHashOf(judgeArgs().packet);
      row.judgment = "他ワーカーの判定文。".repeat(12);
      row.pickReview = "他ワーカーのピックレビュー。".repeat(12);
      row.createdAt = new Date();
    }, 300);
    const r = await judgeDraft(ctx, judgeArgs());
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(true);
    expect(inferenceCalls).toBe(0);
    expect(reviews.length).toBe(1);
  });

  test("古い生成中主張は引き継いで生成する", async () => {
    judgments.set(`${DRAFT_ID}:2`, {
      draftId: DRAFT_ID,
      deckIndex: 2,
      state: "generating",
      generation: 0,
      packetHash: "",
      judgment: "",
      pickReview: "",
      createdAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    const r = await judgeDraft(ctx, judgeArgs());
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(false);
    expect(inferenceCalls).toBe(1);
    expect(judgments.get(`${DRAFT_ID}:2`)!.state).toBe("done");
  });

  test("生成失敗時は保存せず、再試行で成功する", async () => {
    const logs: string[] = [];
    const origError = console.error;
    const origInferenceFails = inferenceFails;
    console.error = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      inferenceFails = true;
      const r1 = await judgeDraft(ctx, judgeArgs());
      expect(r1.ok).toBe(false);
      // 内部エラーの詳細は画面へ出さず、サーバーログへ残す
      expect(r1.error).not.toContain("inference failed");
      const failure = logs
        .map((l) => JSON.parse(l))
        .find((l) => l.event === "inference_failure");
      expect(failure?.errorMessage).toBe("inference failed");
      expect(failure?.draftId).toBe(judgeArgs().draftId);
      expect(failure?.force).toBe(false);
    } finally {
      console.error = origError;
      inferenceFails = origInferenceFails;
    }
    expect(judgments.size).toBe(0);
    expect(reviews.length).toBe(0);
    inferenceFails = false;
    const r2 = await judgeDraft(ctx, judgeArgs());
    expect(r2.ok).toBe(true);
    expect(judgments.size).toBe(1);
    expect(reviews.length).toBe(1);
  });

  test("再判定の失敗では前の判定が残る", async () => {
    const r1 = await judgeDraft(ctx, judgeArgs());
    inferenceFails = true;
    const r2 = await judgeDraft(ctx, judgeArgs({ force: true }));
    expect(r2.ok).toBe(false);
    inferenceFails = false;
    const r3 = await judgeDraft(ctx, judgeArgs());
    expect(r3.cached).toBe(true);
    expect(r3.judgment).toBe(r1.judgment);
    expect(inferenceCalls).toBe(2);
  });

  test("デッキが違えば別に判定し、履歴も別件になる", async () => {
    await judgeDraft(ctx, judgeArgs({ deckIndex: 2 }));
    const r = await judgeDraft(ctx, judgeArgs({ deckIndex: 1 }));
    expect(r.cached).toBe(false);
    expect(inferenceCalls).toBe(2);
    expect(reviews.length).toBe(2);
  });

  test("パケットが変わったら保存済み判定を返さず再生成する", async () => {
    const r1 = await judgeDraft(ctx, judgeArgs({ packet: "進行中のパケット（2勝1敗）", record: "2勝1敗" }));
    expect(r1.cached).toBe(false);
    // イベント終了後に戦績が確定し、パケットが変わった再入力
    const r2 = await judgeDraft(ctx, judgeArgs({ packet: "確定後のパケット（6勝3敗）", record: "6勝3敗" }));
    expect(r2.cached).toBe(false);
    expect(inferenceCalls).toBe(2);
    expect(r2.judgment).not.toBe(r1.judgment);
    // 同じパケットの再入力では再生成しない
    const r3 = await judgeDraft(ctx, judgeArgs({ packet: "確定後のパケット（6勝3敗）", record: "6勝3敗" }));
    expect(r3.cached).toBe(true);
    expect(inferenceCalls).toBe(2);
  });

  test("再生成時は履歴の戦績・デッキ本文も新しい内容へ更新される", async () => {
    await judgeDraft(ctx, judgeArgs({ packet: "旧パケット", record: "2勝1敗", deckText: "Deck\n40 Old Card\n" }));
    await judgeDraft(ctx, judgeArgs({ packet: "新パケット", record: "6勝3敗", deckText: "Deck\n40 New Card\n" }));
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.record).toBe("6勝3敗");
    expect(reviews[0]!.deckText).toBe("Deck\n40 New Card\n");
  });

  test("別ワーカーの同時forceでも推論は1回だけ", async () => {
    await judgeDraft(ctx, judgeArgs());
    expect(inferenceCalls).toBe(1);
    const modB = await import("./actions?workerB" as any);
    const judgeDraftB = (modB as any).Actions.judgeDraft.handler as typeof judgeDraft;
    inferenceGated = true;
    const pA = judgeDraft(ctx, judgeArgs({ force: true }));
    const pB = judgeDraftB(ctx, judgeArgs({ force: true }));
    await new Promise((r) => setTimeout(r, 50));
    const releaser = setInterval(() => inferenceRelease?.(), 30);
    const [rA, rB] = await Promise.all([pA, pB]);
    clearInterval(releaser);
    expect(rA.ok).toBe(true);
    expect(rB.ok).toBe(true);
    // 初回の1回＋同時forceでの再生成1回だけ
    expect(inferenceCalls).toBe(2);
    expect(rA.judgment).toBe(rB.judgment);
    expect(reviews.length).toBe(1);
  });

  test("再生成結果が前回と同文でも同時forceは推論1回で、後からのforceは再生成する", async () => {
    inferenceSameText = true;
    await judgeDraft(ctx, judgeArgs());
    expect(inferenceCalls).toBe(1);
    const modB = await import("./actions?workerB" as any);
    const judgeDraftB = (modB as any).Actions.judgeDraft.handler as typeof judgeDraft;
    inferenceGated = true;
    const pA = judgeDraft(ctx, judgeArgs({ force: true }));
    const pB = judgeDraftB(ctx, judgeArgs({ force: true }));
    await new Promise((r) => setTimeout(r, 50));
    const releaser = setInterval(() => inferenceRelease?.(), 30);
    const [rA, rB] = await Promise.all([pA, pB]);
    clearInterval(releaser);
    expect(rA.ok).toBe(true);
    expect(rB.ok).toBe(true);
    // 同文でも生成通し番号で完了を識別できるため、後続は再生成しない
    expect(inferenceCalls).toBe(2);
    expect(judgments.get(`${DRAFT_ID}:2`)!.generation).toBe(2);
    // 生成完了後に独立して行われたforceでは新たに再生成される
    inferenceGated = false;
    const rC = await judgeDraft(ctx, judgeArgs({ force: true }));
    expect(rC.ok).toBe(true);
    expect(rC.cached).toBe(false);
    expect(inferenceCalls).toBe(3);
    expect(judgments.get(`${DRAFT_ID}:2`)!.generation).toBe(3);
  });

  test("生成中に別パケットのforceが来たら、そのパケットで判定し直す", async () => {
    inferenceGated = true;
    const p1 = judgeDraft(ctx, judgeArgs({ packet: "パケットA" }));
    await new Promise((r) => setTimeout(r, 20));
    const p2 = judgeDraft(ctx, judgeArgs({ packet: "パケットB", force: true }));
    await new Promise((r) => setTimeout(r, 20));
    const releaser = setInterval(() => inferenceRelease?.(), 30);
    const [r1, r2] = await Promise.all([p1, p2]);
    clearInterval(releaser);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    // Aの生成1回＋Bのための再生成1回
    expect(inferenceCalls).toBe(2);
    expect(r2.judgment).not.toBe(r1.judgment);
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.judgment).toBe(r2.judgment);
  });

  test("相手の再生成が失敗したら旧判定を受け入れず自分で生成を試みる", async () => {
    const r1 = await judgeDraft(ctx, judgeArgs());
    expect(inferenceCalls).toBe(1);
    const modB = await import("./actions?workerB" as any);
    const judgeDraftB = (modB as any).Actions.judgeDraft.handler as typeof judgeDraft;
    inferenceGated = true;
    inferenceFails = true;
    const pA = judgeDraft(ctx, judgeArgs({ force: true }));
    await new Promise((r) => setTimeout(r, 30));
    const pB = judgeDraftB(ctx, judgeArgs({ force: true }));
    const releaser = setInterval(() => inferenceRelease?.(), 30);
    const [rA, rB] = await Promise.all([pA, pB]);
    clearInterval(releaser);
    expect(rA.ok).toBe(false);
    // Bは復旧した旧判定を「再生成済み」と受け入れず、自分でも生成を試みて失敗する
    expect(rB.ok).toBe(false);
    expect(inferenceCalls).toBe(3);
    inferenceFails = false;
    const r3 = await judgeDraft(ctx, judgeArgs());
    expect(r3.cached).toBe(true);
    expect(r3.judgment).toBe(r1.judgment);
  });

  test("判定確定後に別ワーカーが新しい世代を確定しても履歴は古い判定へ巻き戻らない", async () => {
    const modB = await import("./actions?workerB" as any);
    const judgeDraftB = (modB as any).Actions.judgeDraft.handler as typeof judgeDraft;
    let rB: any;
    // Aが判定を judgments へ確定した直後（履歴保存前）に、Bの再判定を完了させる
    onJudgmentCompleted = async () => {
      rB = await judgeDraftB(ctx, judgeArgs({ force: true }));
    };
    const rA = await judgeDraft(ctx, judgeArgs());
    expect(rB.ok).toBe(true);
    expect(rA.ok).toBe(true);
    // Aの履歴保存は rowsAffected=0 で不成立と判定され、最新（B）を読み直して返す
    expect(rA.cached).toBe(true);
    expect(rA.reviewId).toBe(reviews[0]!.id);
    expect(rB.reviewId).toBe(reviews[0]!.id);
    // Aは自分の古い判定を履歴へ書かず、Bの判定に揃う
    expect(rA.judgment).toBe(rB.judgment);
    expect(judgments.get(`${DRAFT_ID}:2`)!.generation).toBe(2);
    expect(judgments.get(`${DRAFT_ID}:2`)!.judgment).toBe(rB.judgment);
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.judgment).toBe(rB.judgment);
    expect(inferenceCalls).toBe(2);
  });

  test("キャッシュ読み取り後に別ワーカーが再判定しても古い内容を履歴へ書かない", async () => {
    const r1 = await judgeDraft(ctx, judgeArgs());
    expect(r1.ok).toBe(true);
    const modB = await import("./actions?workerB" as any);
    const judgeDraftB = (modB as any).Actions.judgeDraft.handler as typeof judgeDraft;
    let rB: any;
    // Aが保存済み判定を読み取った直後（履歴保存前）に、Bの再判定を完了させる
    onJudgmentRead = async () => {
      rB = await judgeDraftB(ctx, judgeArgs({ force: true }));
    };
    const rA = await judgeDraft(ctx, judgeArgs());
    expect(rB.ok).toBe(true);
    expect(rA.ok).toBe(true);
    expect(rA.judgment).toBe(rB.judgment);
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.judgment).toBe(rB.judgment);
    expect(inferenceCalls).toBe(2);
  });

  test("主張が引き継がれたら古い生成結果で上書きしない", async () => {
    inferenceGated = true;
    const p = judgeDraft(ctx, judgeArgs());
    await new Promise((r) => setTimeout(r, 20));
    // 別ワーカーが引き継いで完了した状態を再現する
    const row = judgments.get(`${DRAFT_ID}:2`)!;
    row.state = "done";
    row.judgment = "引き継ぎ側の判定文。".repeat(12);
    row.pickReview = "引き継ぎ側のピックレビュー。".repeat(12);
    row.createdAt = new Date();
    inferenceRelease?.();
    const r = await p;
    expect(r.ok).toBe(true);
    expect(r.judgment).toBe(row.judgment);
    expect(reviews.length).toBe(1);
    expect(reviews[0]!.judgment).toBe(row.judgment);
    expect(judgments.get(`${DRAFT_ID}:2`)!.judgment).toBe(row.judgment);
  });

  test("判定パケット本文を保存し、応答と履歴に添える", async () => {
    const packet = "データ: 17Lands（2026-12-24取得）\n判定パケット本文";
    const r = await judgeDraft(ctx, judgeArgs({ packet }));
    expect(r.ok).toBe(true);
    expect(r.packet).toBe(packet);
    expect(judgments.get(`${DRAFT_ID}:2`)!.packet).toBe(packet);
    const list = await (Actions as any).listReviews.handler(ctx, {});
    expect(list.reviews[0].judgmentPacket).toBe(packet);
    // 再入力（キャッシュ）でも保存済みパケットが返る。
    const r2 = await judgeDraft(ctx, judgeArgs({ packet }));
    expect(r2.cached).toBe(true);
    expect(r2.packet).toBe(packet);
    expect(inferenceCalls).toBe(1);
  });

  test("統計更新でパケットが変われば再生成し、新しいパケットを保存する", async () => {
    const r1 = await judgeDraft(ctx, judgeArgs({ packet: "データ: 17Lands（2026-12-24取得）\n旧パケット" }));
    const r2 = await judgeDraft(ctx, judgeArgs({ packet: "データ: 17Lands（2026-12-25取得）\n新パケット" }));
    expect(r1.packet).toContain("2026-12-24");
    expect(r2.cached).toBe(false);
    expect(r2.packet).toContain("2026-12-25");
    expect(judgments.get(`${DRAFT_ID}:2`)!.packet).toBe(r2.packet);
    expect(inferenceCalls).toBe(2);
  });

  test("パケット未保存の旧判定は、材料一致時にパケットを補完する", async () => {
    const packet = "データ: 17Lands（2026-12-24取得）\n旧形式のパケット";
    judgments.set(`${DRAFT_ID}:2`, {
      draftId: DRAFT_ID,
      deckIndex: 2,
      state: "done",
      generation: 3,
      packetHash: packetHashOf(packet),
      packet: null,
      judgment: "旧判定文。".repeat(12),
      pickReview: "旧ピックレビュー。".repeat(12),
      createdAt: new Date(),
    });
    const r = await judgeDraft(ctx, judgeArgs({ packet }));
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(true);
    expect(r.packet).toBe(packet);
    expect(judgments.get(`${DRAFT_ID}:2`)!.packet).toBe(packet);
    expect(inferenceCalls).toBe(0);
  });
});
