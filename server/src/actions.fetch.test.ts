// PR-D (#4) 検証ハーネス: fetch と DB を差し替えて Actions.fetchDraft を実コードで実行する。
import { describe, test, expect, beforeEach } from "bun:test";
import { Actions } from "./actions";

const DRAFT_ID = "0123456789abcdef0123456789abcdef";
const URL_ARG = `https://www.17lands.com/details/${DRAFT_ID}`;

// ---- フェイクDB（draftCache の select/insert/update を、条件付き更新の意味まで含めて実装） ----
type Row = { draftId: string; picklogText: string; pickCount: number; bundleJson: string | null; fetchedAt?: Date };
let store = new Map<string, Row>();
let afterSelectHook: (() => void) | null = null;
let casMisses = 0;

// drizzle の and(eq(...), eq(...)/isNull(...)) 条件から列名→値の対応を取り出す。
// SQLのNULL比較の意味も再現する: `= NULL` は成立せず、IS NULL のときだけ一致する。
function extractEqPairs(cond: any): Record<string, unknown> {
  const pairs: Record<string, unknown> = {};
  let sqlText = "";
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (Array.isArray(node.value) && node.value.every((v: unknown) => typeof v === "string")) {
      sqlText += node.value.join("");
    }
    if (typeof node.name === "string" && typeof node.columnType === "string") {
      pairs.__lastColumn = node.name;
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
      from: () => ({
        where: () => {
          const snap = [...store.values()];
          if (afterSelectHook) {
            const h = afterSelectHook;
            afterSelectHook = null;
            h();
          }
          return Promise.resolve(snap);
        },
      }),
    }),
    insert: () => ({
      values: (v: Row) => ({
        onConflictDoUpdate: ({ set }: { set: Partial<Row> }) => {
          const cur = store.get(v.draftId);
          store.set(v.draftId, cur ? { ...cur, ...set } : { ...v });
          return Promise.resolve();
        },
        onConflictDoNothing: () => ({
          returning: () => {
            if (store.has(v.draftId)) return Promise.resolve([]);
            const row = { ...v };
            store.set(v.draftId, row);
            return Promise.resolve([row]);
          },
        }),
      }),
    }),
    update: () => ({
      set: (s: Partial<Row>) => ({
        where: (cond: any) => ({
          returning: () => {
            const m = extractEqPairs(cond);
            const row = store.get(String(m.draft_id));
            const bundleMatches =
              row !== undefined &&
              (m.__bundleJsonIsNull === true
                ? row.bundleJson === null
                : m.bundle_json !== null && row.bundleJson === m.bundle_json);
            if (!row || !bundleMatches) {
              casMisses += 1;
              return Promise.resolve([]);
            }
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

// ---- fetch スタブ ----
let counts: Record<string, number> = {};
let failPlan: Record<string, number> = {}; // key -> 残り失敗回数（HTTPステータスは failStatus）
let failStatus = 500;
let delayMs = 0;
let eventPayload: any;

function finalEvent() {
  const match = (won: boolean, di: number) => ({ won, game_results: [{ deck_index: di }] });
  return {
    metadata: {
      wins: 6, losses: 3, format: "QuickDraft", deck_colors: "RG",
      deck_links: [`https://www.17lands.com/deck/${DRAFT_ID}/0`, `https://www.17lands.com/deck/${DRAFT_ID}/1`],
    },
    details: { match_results: [match(true, 0), match(false, 0), match(true, 1), match(true, 1), match(true, 1), match(true, 1), match(true, 1), match(false, 1), match(false, 1)] },
  };
}
function provisionalEvent() {
  const e = finalEvent();
  e.metadata.wins = 2; e.metadata.losses = 1;
  e.metadata.deck_links = [`https://www.17lands.com/deck/${DRAFT_ID}/0`];
  e.details.match_results = [
    { won: true, game_results: [{ deck_index: 0 }] },
    { won: true, game_results: [{ deck_index: 0 }] },
    { won: false, game_results: [{ deck_index: 0 }] },
  ];
  return e;
}
function deckPayload(index: number) {
  const cards: Record<string, { name: string }> = { "1": { name: "Card A" }, "2": { name: "Card B" }, "3": { name: "Card C" }, "4": { name: "Mountain" } };
  const main = index === 0 ? [1, 1, 2, 4, 4] : [1, 1, 3, 4, 4];
  return { data: { cards, groups: { Maindeck: main, Sideboard: [2] }, event_info: { deck_colors: "RG" } } };
}
function draftPayload() {
  const pick = (n: number, taken: string) => ({
    pack_number: 0, pick_number: n, pick: { name: taken },
    available: [{ name: "Card A" }, { name: "Card B" }, { name: taken }],
  });
  return { picks: [pick(0, "Card A"), pick(1, "Card B"), pick(2, "Card C")] };
}

function installFetch() {
  counts = {};
  (globalThis as any).fetch = async (url: string) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const u = String(url);
    let key = "other";
    let payload: any = {};
    if (u.includes("/data/event_details")) { key = "event"; payload = eventPayload; }
    else if (u.includes("/api/deck/draft/")) { const m = u.match(/deck_index=(\d+)/); key = `deck${m?.[1]}`; payload = deckPayload(Number(m?.[1] ?? 0)); }
    else if (u.includes("/data/draft")) { key = "draft"; payload = draftPayload(); }
    counts[key] = (counts[key] ?? 0) + 1;
    if ((failPlan[key] ?? 0) > 0) {
      failPlan[key] = (failPlan[key] ?? 0) - 1;
      return { ok: false, status: failStatus, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => payload };
  };
}

const fetchDraft = (Actions as any).fetchDraft.handler as (c: any, a: { url: string }) => Promise<any>;

beforeEach(() => {
  store = new Map();
  afterSelectHook = null;
  casMisses = 0;
  failPlan = {};
  failStatus = 500;
  delayMs = 0;
  eventPayload = finalEvent();
  installFetch();
});

describe("PR-D 部分保存と再開", () => {
  test("途中失敗で部分が残り、再実行時は不足分だけ取得して完成する", async () => {
    failPlan = { deck1: 1 };
    const r1 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain("不足分だけ");
    const row1 = store.get(DRAFT_ID);
    expect(row1).toBeDefined();
    const p1 = JSON.parse(row1!.bundleJson!);
    expect(p1.partial).toBe(true);
    expect(p1.event?.wins).toBe(6);
    expect(p1.decks.map((d: any) => d.index)).toEqual([0]);
    expect(counts).toEqual({ event: 1, deck0: 1, deck1: 1 });

    const r2 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r2.ok).toBe(true);
    expect(r2.record).toBe("6勝3敗");
    expect(r2.decks.length).toBe(2);
    expect(r2.pickCount).toBe(3);
    expect(r2.mainDeckIndex).toBe(1);
    // 不足分だけ: event/deck0 は再取得なし、deck1 と draft のみ追加
    expect(counts).toEqual({ event: 1, deck0: 1, deck1: 2, draft: 1 });
    const done = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(done.partial).toBeUndefined();
    expect(done.decks.length).toBe(2);

    const r3 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r3.ok).toBe(true);
    expect(r3.cached).toBe(true);
    expect(counts).toEqual({ event: 1, deck0: 1, deck1: 2, draft: 1 });
  });

  test("同時実行3件で取得は1回にまとまる", async () => {
    delayMs = 30;
    const rs = await Promise.all([fetchDraft(ctx, { url: URL_ARG }), fetchDraft(ctx, { url: URL_ARG }), fetchDraft(ctx, { url: URL_ARG })]);
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(counts).toEqual({ event: 1, deck0: 1, deck1: 1, draft: 1 });
  });

  test("403では即停止し自動リトライせず、部分は残る", async () => {
    failPlan = { deck0: 1 };
    failStatus = 403;
    const r1 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain("制限");
    expect(counts.deck0).toBe(1);
    expect(counts.deck1).toBeUndefined();
    const p = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(p.partial).toBe(true);
    expect(p.event?.wins).toBe(6);
    expect(p.decks).toEqual([]);

    const r2 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r2.ok).toBe(true);
    expect(counts.event).toBe(1); // event は再取得なし
  });

  test("旧形式の完成キャッシュはそのまま使える（取得0回）", async () => {
    const legacy = {
      record: "2勝3敗", format: "QuickDraft", colors: "RG", provisional: false,
      defaultMainDeckIndex: 0,
      decks: [{ index: 0, deckText: "Deck\n1 Card A\n", colors: "RG" }],
      usage: [], diffs: [], summaryLines: [], diffLines: [], picklogText: "P1P1 取: Card A\n", pickCount: 1,
    };
    store.set(DRAFT_ID, { draftId: DRAFT_ID, picklogText: legacy.picklogText, pickCount: 1, bundleJson: JSON.stringify(legacy) });
    const r = await fetchDraft(ctx, { url: URL_ARG });
    expect(r.ok).toBe(true);
    expect(r.cached).toBe(true);
    expect(r.record).toBe("2勝3敗");
    expect(counts).toEqual({});
  });

  test("旧形式の picklog のみキャッシュは再取得しない", async () => {
    store.set(DRAFT_ID, { draftId: DRAFT_ID, picklogText: "P1P1 取: Card A\n", pickCount: 1, bundleJson: null });
    const r = await fetchDraft(ctx, { url: URL_ARG });
    expect(r.ok).toBe(true);
    expect(r.pickCount).toBe(1);
    expect(counts.draft).toBeUndefined();
  });

  test("進行中イベントで途中失敗しても、終了後の再実行で最終戦績になる", async () => {
    eventPayload = provisionalEvent();
    failPlan = { deck0: 1 };
    const r1 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r1.ok).toBe(false);
    const p1 = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(p1.partial).toBe(true);
    expect(p1.event).toBeUndefined(); // 進行中の event は保存しない
    // イベントが終了した想定で最終結果に差し替え
    eventPayload = finalEvent();
    const r2 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r2.ok).toBe(true);
    expect(r2.record).toBe("6勝3敗");
    expect(r2.provisional).toBe(false);
    expect(r2.decks.length).toBe(2);
    expect(counts.event).toBe(2); // event だけ取り直す
  });

  test("進行中は完成として固定せず、終了後に event だけ取り直して完成する", async () => {
    eventPayload = provisionalEvent();
    const r1 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r1.ok).toBe(true);
    expect(r1.record).toBe("2勝1敗");
    expect(r1.provisional).toBe(true);
    const p1 = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(p1.partial).toBe(true); // 完成バンドルとして保存されていない
    expect(p1.decks.map((d: any) => d.index)).toEqual([0]);
    expect(p1.pickCount).toBe(3);

    eventPayload = finalEvent();
    const r2 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r2.ok).toBe(true);
    expect(r2.record).toBe("6勝3敗");
    expect(r2.decks.length).toBe(2);
    // deck0 と draft は再取得なし、event と deck1 のみ追加
    expect(counts).toEqual({ event: 2, deck0: 1, deck1: 1, draft: 1 });
    const done = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(done.partial).toBeUndefined();
  });

  test("別ワーカーが完成させた後でも、部分保存で完成キャッシュを壊さない", async () => {
    // 同一モジュールの in-flight 共有を避けるため、別モジュールとして読み直す
    const modB = await import("./actions?workerB" as any);
    const fetchDraftB = (modB as any).Actions.fetchDraft.handler as typeof fetchDraft;
    // B の event 取得だけ遅らせ、その間に A が完成させる。B の deck0 は失敗させる
    let eventCalls = 0;
    const baseFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init?: any) => {
      const u = String(url);
      if (u.includes("/data/event_details")) {
        eventCalls += 1;
        if (eventCalls === 1) await new Promise((r) => setTimeout(r, 80)); // B（先に開始）
      }
      if (u.includes("deck_index=0") && (counts.deck0 ?? 0) >= 1) {
        counts.deck0 = (counts.deck0 ?? 0) + 1;
        return { ok: false, status: 500, json: async () => ({}) }; // B の deck0（2回目）
      }
      return baseFetch(url, init);
    };
    const pB = fetchDraftB(ctx, { url: URL_ARG });
    await new Promise((r) => setTimeout(r, 10));
    const rA = await fetchDraft(ctx, { url: URL_ARG });
    expect(rA.ok).toBe(true);
    const rB = await pB;
    // B は A の完成バンドルを受け取るか、少なくとも完成キャッシュが残る
    const stored = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(stored.partial).toBeUndefined();
    expect(stored.record).toBe("6勝3敗");
    expect(rB.ok).toBe(true);
    expect(rB.record).toBe("6勝3敗");
  });

  test("Bが部分を読んだ後にAが完成させても、Bの古い部分保存で完成キャッシュは退行しない", async () => {
    // レビュー指摘の順序を明示的に再現する:
    // 1. B が部分キャッシュを読み取る（savePartial の select）
    // 2. A が完成バンドルを書き込む
    // 3. B が古い部分バンドルを書き込もうとする → 条件付き更新で弾かれる
    const modB = await import("./actions?workerB2" as any);
    const fetchDraftB = (modB as any).Actions.fetchDraft.handler as typeof fetchDraft;
    // 初期状態: event と deck0 まで保存済みの部分バンドル
    const partialSeed = {
      partial: true,
      event: {
        wins: 6, losses: 3, format: "QuickDraft", colors: "RG", indices: [0, 1],
        usage: [{ index: 0, wins: 1, losses: 1 }, { index: 1, wins: 5, losses: 2 }],
        lastDeckIndex: 1, provisional: false,
      },
      decks: [{ index: 0, deckText: "Deck\n2 Card A\n1 Card B\n2 Mountain\n\nSideboard\n1 Card B\n", colors: "RG" }],
      picklogText: "",
      pickCount: 0,
    };
    store.set(DRAFT_ID, { draftId: DRAFT_ID, picklogText: "", pickCount: 0, bundleJson: JSON.stringify(partialSeed) });
    const completeBundle = {
      record: "6勝3敗", format: "QuickDraft", colors: "RG", provisional: false,
      defaultMainDeckIndex: 1,
      decks: [
        { index: 0, deckText: "Deck\n2 Card A\n1 Card B\n2 Mountain\n\nSideboard\n1 Card B\n", colors: "RG" },
        { index: 1, deckText: "Deck\n2 Card A\n1 Card C\n2 Mountain\n\nSideboard\n1 Card B\n", colors: "RG" },
      ],
      usage: partialSeed.event.usage, diffs: [], summaryLines: [], diffLines: [],
      picklogText: "P1P1 取: Card A\n", pickCount: 1,
    };
    // B の deck1 取得中に、B の savePartial の select 直後で A の完成書き込みが入るよう仕込む
    const baseFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init?: any) => {
      const u = String(url);
      if (u.includes("deck_index=1")) {
        afterSelectHook = () => {
          store.set(DRAFT_ID, {
            draftId: DRAFT_ID,
            picklogText: completeBundle.picklogText,
            pickCount: completeBundle.pickCount,
            bundleJson: JSON.stringify(completeBundle),
          });
        };
      }
      return baseFetch(url, init);
    };
    const rB = await fetchDraftB(ctx, { url: URL_ARG });
    // 条件付き更新が実際に弾いたこと（書き込み時点の保護が働いたこと）
    expect(casMisses).toBeGreaterThanOrEqual(1);
    // 完成バンドルが保持され、B もそれで応答する
    const stored = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(stored.partial).toBeUndefined();
    expect(stored.record).toBe("6勝3敗");
    expect(stored.decks.length).toBe(2);
    expect(rB.ok).toBe(true);
    expect(rB.record).toBe("6勝3敗");
    expect(rB.decks.length).toBe(2);
  });

  test("bundle_json がNULLの旧形式キャッシュでも部分保存と再開が進む", async () => {
    // SQLでは `bundle_json = NULL` が成立しないため、IS NULL で照合しないと
    // 部分保存がCASに失敗し続ける。フェイクDBはその意味を再現している。
    store.set(DRAFT_ID, { draftId: DRAFT_ID, picklogText: "P1P1 取: Card A\n", pickCount: 1, bundleJson: null });
    failPlan = { deck1: 1 };
    const r1 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r1.ok).toBe(false);
    expect(casMisses).toBe(0); // NULL照合で弾かれていない
    const p1 = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(p1.partial).toBe(true);
    expect(p1.event?.wins).toBe(6);
    expect(p1.decks.map((d: any) => d.index)).toEqual([0]);
    expect(p1.pickCount).toBe(1); // 旧キャッシュのピックログを引き継ぐ

    const r2 = await fetchDraft(ctx, { url: URL_ARG });
    expect(r2.ok).toBe(true);
    expect(r2.record).toBe("6勝3敗");
    expect(r2.pickCount).toBe(1);
    expect(counts).toEqual({ event: 1, deck0: 1, deck1: 2 }); // draft は再取得なし
    const done = JSON.parse(store.get(DRAFT_ID)!.bundleJson!);
    expect(done.partial).toBeUndefined();
  });
});
