// actions.ts — サーバー側アクション。
// 17Lands JSONの取得（イベント結果→デッキ全件→ドラフト、draft_id単位キャッシュ、
// 403・429では即停止）と、レビュー履歴の保存・取得を担う。
// アカウント系IDと試合中の詳細は保存も返却もしない。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import * as schema from "./schema";
import { SEED_PICK_FLAGS, SEED_PICK_REVIEW, SEED_PICKLOG } from "./seedPick";
import { getStatsData, getStatsStatus, runFetchStats, STATS_USER_AGENT } from "./stats";

// 初期サンプル（2026-12-20 RG 2勝3敗）。仕様どおり履歴第1号として一度だけ入れる。
const SEED_DECK = `Deck
1 Captain's Tutelage
1 Dahar Master
2 Munitions Enthusiast
1 The Naked Time
1 Perils of the Past
2 Starfleet Security
1 Common Goal
1 Dathon and Picard at El-Adrel
1 David and Carol Marcus, Creators
1 Dominion Assault Force
1 Dominion Supervisor
1 Hologram Stalker
2 I'm a Doctor, Not a . . .
2 Photosynthetic Physician
1 Saurian Explorer
1 Cleveland Booker, Empath
1 Dal R'El, Augment Orphan
1 Class-F Shuttlecraft
1 Cybernetic Specialist
9 Mountain
8 Forest

Sideboard
1 Federation Field Medic
1 Shuttle Ace
1 Test of Conviction
1 Una Chin-Riley, Number One
1 U.S.S. Excelsior, Cutting Edge
1 Anthropological Mission
1 Dominion Saboteur
1 Cha'DIch Investigator
1 Obsidian Order Operative
1 Academy Instructor
1 Captain's Tutelage
1 The Naked Time
1 Dathon and Picard at El-Adrel
1 I'm a Doctor, Not a . . .
1 Warp Speed
1 Class-F Shuttlecraft
1 Sickbay
1 Sacred Foundry
`;

const SEED_JUDGMENT = `# 判定文 2026-12-20 TRK RG 2勝3敗

総合 C+。カードパワー B-、カーブ C+、インタラクション D+、シナジー B-、マナ B-、フィニッシャー C-。

敗因の切り分け：構築の問題が主で、運は副次的。無条件除去0枚（トロフィー中央値4枚に対し除去2枚）、自クリーチャー依存呪文6枚（中央値2枚）、序盤生物8枚（中央値10枚）で戦闘を強制できず、コンバットトリックが除去として機能しなかった。平均GIH 57.0%は環境平均56.1%を上回るが、トロフィー中央値58.0%には届かない。

組み直し案：
- 安定版［推奨］：ダソンとピカード、宇宙艦隊の保安部員1枚を抜き、いや、私は医者であって......3枚目とアカデミーの指導員を入れる。横展開でブロックを強制する
- 除去スプラッシュ版：サイバネティクスの専門家と山1枚を抜き、最新鋭、U.S.S. エクセルシオールと聖なる鋳造所を入れる。白マナ源3つで安定性と引き換え

次回への持ち帰り：除去は相手の同意なしに盤面を書き換える選択肢。トリックは相手が戦闘を避けられないときだけ除去になる。序盤生物の密度が先、トリックは後。
`;

const reviewSchema = z.object({
  id: z.number(),
  deckText: z.string(),
  record: z.string(),
  picklogText: z.string(),
  pickFlags: z.string(),
  pickReview: z.string(),
  judgment: z.string(),
  deckIndex: z.number(),
  deckSummary: z.string(),
  diffSummary: z.string(),
  reviewDate: z.string(),
  // 保存済み判定の生成に使ったパケット本文。未保存（旧形式）なら空文字。
  judgmentPacket: z.string(),
});

async function ensureSeed(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meta).where(eq(schema.meta.key, "seeded_v1"));
  if (rows.length === 0) {
    // 並行実行でも履歴が重複しないよう、シード済みマークをバッチの先頭に置く。
    // バッチは原子的なので、敗れた側はマークの主キー競合で全体が失敗し、
    // 履歴レコードも入らない。
    try {
      await db.batch([
        db.insert(schema.meta).values({ key: "seeded_v1", value: "1" }),
        db.insert(schema.reviews).values({
          deckText: SEED_DECK,
          record: "2勝3敗",
          picklogText: SEED_PICKLOG,
          pickFlags: SEED_PICK_FLAGS,
          pickReview: SEED_PICK_REVIEW,
          judgment: SEED_JUDGMENT,
          reviewDate: "2026-12-20",
        }),
        db.insert(schema.meta).values({ key: "pick_migrated_v1", value: "1" }),
      ]);
    } catch (e) {
      // 競合で負けた場合はマークが存在するので通常経路に戻る。
      // マークが無ければ本来のエラーなので再スローする。
      const again = await db.select().from(schema.meta).where(eq(schema.meta.key, "seeded_v1"));
      if (again.length === 0) throw e;
    }
    return;
  }
  await migratePickData(ctx);
}

// 既存の履歴第1号（2026-12-20 RG）へピックログ・旗立て結果・ピックレビュー文を
// 一度だけ移行する。レコードは更新のみで、履歴件数は変えない。
// すでに入力がある欄は上書きしない。対象が削除済みなら何もしない。
async function migratePickData(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const done = await db.select().from(schema.meta).where(eq(schema.meta.key, "pick_migrated_v1"));
  if (done.length > 0) return;
  const rows = await db.select().from(schema.reviews).orderBy(schema.reviews.id);
  const target = rows.find((r) => r.reviewDate === "2026-12-20" && r.record === "2勝3敗");
  // 並行実行でも移行マークの競合でエラーにならないようにする。
  // 更新自体は同じ値の上書きで冪等なので、両方が走っても結果は同じになる。
  const mark = db
    .insert(schema.meta)
    .values({ key: "pick_migrated_v1", value: "1" })
    .onConflictDoNothing();
  if (!target) {
    await mark;
    return;
  }
  const patch: Partial<typeof schema.reviews.$inferInsert> = {};
  if (!target.picklogText) patch.picklogText = SEED_PICKLOG;
  if (!target.pickFlags) patch.pickFlags = SEED_PICK_FLAGS;
  if (!target.pickReview) patch.pickReview = SEED_PICK_REVIEW;
  if (Object.keys(patch).length === 0) {
    await mark;
    return;
  }
  await db.batch([
    db.update(schema.reviews).set(patch).where(eq(schema.reviews.id, target.id)),
    mark,
  ]);
}


// ドラフト／デッキ／イベント結果URL、またはdraft_id単体からdraft_idを抽出する。
// デッキURL（/deck/<id>/<n>）ではdeck_indexも取り、主対象として優先する。
function extractDraftRef(
  text: string,
): { draftId: string; deckIndex: number | null; mock: boolean } | null {
  const t = text.trim();
  const mockM = t.match(/\/site_draft_replay\/([0-9a-fA-F]{16,})/);
  if (mockM?.[1]) return { draftId: mockM[1].toLowerCase(), deckIndex: null, mock: true };
  // API形式（/data/site_draft_replay?draft_id=...）もモックとして認識する。
  // 認識しないと draft_id= の汎用マッチで実ドラフト経路へ行ってしまう。
  const mockApiM = t.includes("site_draft_replay")
    ? t.match(/draft_id=([0-9a-fA-F]{16,})/)
    : null;
  if (mockApiM?.[1]) return { draftId: mockApiM[1].toLowerCase(), deckIndex: null, mock: true };
  const deckM = t.match(/\/deck\/([0-9a-fA-F]{16,})\/(\d+)/);
  if (deckM?.[1]) {
    return { draftId: deckM[1].toLowerCase(), deckIndex: parseInt(deckM[2] ?? "0", 10), mock: false };
  }
  const m =
    t.match(/\/(?:draft|picks|details|deck)\/([0-9a-fA-F]{16,})/) ??
    t.match(/draft_id=([0-9a-fA-F]{16,})/);
  if (m?.[1]) return { draftId: m[1].toLowerCase(), deckIndex: null, mock: false };
  if (/^[0-9a-fA-F]{16,}$/.test(t)) return { draftId: t.toLowerCase(), deckIndex: null, mock: false };
  return null;
}

const deckEntrySchema = z.object({
  index: z.number(),
  deckText: z.string(),
  colors: z.string(),
});
const usageEntrySchema = z.object({
  index: z.number(),
  wins: z.number(),
  losses: z.number(),
});
const diffCardSchema = z.object({ name: z.string(), count: z.number() });
const diffEntrySchema = z.object({
  from: z.number(),
  to: z.number(),
  out: z.array(diffCardSchema),
  into: z.array(diffCardSchema),
  swapped: z.number(),
  major: z.boolean(),
  majorReason: z.string(),
});

const fetchDraftResponse = z.object({
  ok: z.boolean(),
  draftId: z.string(),
  cached: z.boolean(),
  error: z.string(),
  record: z.string(),
  format: z.string(),
  colors: z.string(),
  provisional: z.boolean(),
  mainDeckIndex: z.number(),
  mainDeckSpecified: z.boolean(),
  decks: z.array(deckEntrySchema),
  usage: z.array(usageEntrySchema),
  diffs: z.array(diffEntrySchema),
  summaryLines: z.array(z.string()),
  diffLines: z.array(z.string()),
  picklogText: z.string(),
  pickCount: z.number(),
});
type FetchDraftResult = z.infer<typeof fetchDraftResponse>;

// キャッシュに保存する整形済み一式。アカウント系IDと試合内詳細
// （drawn_cards、opening_hand、mulligan_hands等）は含めない。
interface DraftBundle {
  kind?: "real";
  record: string;
  format: string;
  colors: string;
  provisional: boolean;
  defaultMainDeckIndex: number;
  decks: z.infer<typeof deckEntrySchema>[];
  usage: z.infer<typeof usageEntrySchema>[];
  diffs: z.infer<typeof diffEntrySchema>[];
  summaryLines: string[];
  diffLines: string[];
  picklogText: string;
  pickCount: number;
}

// 取得途中まで保存する部分バンドル。bundle_json に { partial: true, ... } として入れる。
// イベント結果は生JSONではなく派生値だけを保存する（アカウント系IDを含めないため）。
// 途中で失敗しても取得済みの部分は残り、再実行時は不足分だけを取得する。
interface EventPart {
  wins: number;
  losses: number;
  format: string;
  colors: string;
  indices: number[];
  usage: DraftBundle["usage"];
  lastDeckIndex: number | null;
  provisional: boolean;
}

interface PartialBundle {
  kind?: "real";
  partial: true;
  event?: EventPart;
  decks: DraftBundle["decks"];
  picklogText: string;
  pickCount: number;
}

type LoadResult = { bundle: DraftBundle; cached: boolean } | { error: string };

// 実ドラフトとモックドラフトは同じ draft_cache テーブルを draft_id キーで使うため、
// バンドルJSON内の種別で区別し、相手種別のキャッシュを上書き・取り込みしない。
// 種別が判定できない壊れたキャッシュは null（自己回復のため上書き可）とする。
type BundleKind = "real" | "mock";

function bundleKindOfJson(
  bundleJson: string | null | undefined,
  picklogText?: string | null,
): BundleKind | null {
  if (!bundleJson) {
    // bundle_json の無い旧形式レコードでピックログだけあるものは実ドラフトの旧キャッシュ。
    return picklogText ? "real" : null;
  }
  try {
    const parsed = JSON.parse(bundleJson) as Record<string, unknown>;
    if (parsed.mock === true || parsed.kind === "mock") return "mock";
    if (parsed.partial === true || parsed.kind === "real" || Array.isArray(parsed.decks)) {
      return "real";
    }
  } catch {
    // 壊れたキャッシュは種別不明として扱う
  }
  return null;
}

class BundleKindConflictError extends Error {}

const REAL_KIND_CONFLICT_MSG =
  "このdraft_idはモックドラフトとしてキャッシュされています。実ドラフトとして取得できません。「モックドラフト」タブで開いてください。";
const MOCK_KIND_CONFLICT_MSG =
  "このdraft_idは実ドラフトとしてキャッシュされています。モックドラフトとして取得できません。「レビュー作成」タブで開いてください。";

// 完成バンドルの書き込み。読み取り時点の bundle_json と一致する場合だけ更新する
// 条件付き更新（CAS）で行い、相手種別のキャッシュがある場合は上書きしない。
type WriteOutcome =
  | { status: "written" }
  | { status: "kind-conflict" }
  | { status: "exists"; bundleJson: string };

async function writeBundleCas(
  ctx: Ctx,
  draftId: string,
  bundleJson: string,
  picklogText: string,
  pickCount: number,
  kind: BundleKind,
): Promise<WriteOutcome> {
  const db = ctx.db<typeof schema>();
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await db
      .select()
      .from(schema.draftCache)
      .where(eq(schema.draftCache.draftId, draftId));
    const row = rows[0];
    if (!row) {
      const inserted = await db
        .insert(schema.draftCache)
        .values({ draftId, picklogText, pickCount, bundleJson, fetchedAt: new Date() })
        .onConflictDoNothing()
        .returning();
      if (inserted.length) return { status: "written" };
      continue; // 先に別ワーカーが書いた。読み直す
    }
    const existingKind = bundleKindOfJson(row.bundleJson, row.picklogText);
    if (existingKind && existingKind !== kind) return { status: "kind-conflict" };
    const expectedBundleJson: string | null = row.bundleJson;
    const updated = await db
      .update(schema.draftCache)
      .set({ picklogText, pickCount, bundleJson, fetchedAt: new Date() })
      .where(
        and(
          eq(schema.draftCache.draftId, draftId),
          expectedBundleJson === null
            ? isNull(schema.draftCache.bundleJson)
            : eq(schema.draftCache.bundleJson, expectedBundleJson),
        ),
      )
      .returning();
    if (updated.length) return { status: "written" };
    // 保存値が変わっていた。読み直して種別を確認し直す
  }
  const rows = await db
    .select()
    .from(schema.draftCache)
    .where(eq(schema.draftCache.draftId, draftId));
  const row = rows[0];
  const existingKind = bundleKindOfJson(row?.bundleJson, row?.picklogText);
  if (existingKind && existingKind !== kind) return { status: "kind-conflict" };
  return { status: "exists", bundleJson: row?.bundleJson ?? "" };
}

function parseCachedBundle(bundleJson: string | null | undefined): {
  complete?: DraftBundle;
  partial?: PartialBundle;
  mock?: boolean;
} {
  if (!bundleJson) return {};
  try {
    const parsed = JSON.parse(bundleJson) as Record<string, unknown>;
    if (parsed.mock === true || parsed.kind === "mock") return { mock: true };
    if (parsed.partial === true) {
      return { partial: parsed as unknown as PartialBundle };
    }
    const bundle = parsed as unknown as DraftBundle;
    if (bundle.decks?.length) return { complete: bundle };
  } catch {
    // 壊れたキャッシュは無視して取得し直す
  }
  return {};
}

// 部分バンドルを保存する。保存済みの部分とは単調に合流させ（デッキは index 単位の和集合、
// ピックログは空で上書きしない）、完成バンドルが既にある場合は上書きせずそれを返す。
// event は置換セマンティクス: 呼び出し側が渡さなければ保存済み event も残さない
// （進行中イベントの古い派生値を固定しないため。event は再取得できる）。
//
// 書き込みは条件付き更新（CAS）で行う: 合流の根拠にした bundle_json と書き込み時点の
// 保存値が一致する場合だけ更新する単一のUPDATEなので、読み取りと書き込みの間に
// 別ワーカーが完成バンドルを書いていれば更新は0件になり、完成キャッシュは退行しない。
// その場合は読み直して合流し直す（完成バンドルならそれを返す）。
async function savePartial(
  ctx: Ctx,
  draftId: string,
  partial: PartialBundle,
  opts?: { replaceDecks?: boolean },
): Promise<DraftBundle | null> {
  const db = ctx.db<typeof schema>();
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await db
      .select()
      .from(schema.draftCache)
      .where(eq(schema.draftCache.draftId, draftId));
    const row = rows[0];
    const current = parseCachedBundle(row?.bundleJson);
    if (current.mock) throw new BundleKindConflictError(REAL_KIND_CONFLICT_MSG);
    if (current.complete) return current.complete;

    const merged: PartialBundle = {
      kind: "real",
      partial: true,
      decks: partial.decks,
      picklogText: partial.picklogText,
      pickCount: partial.pickCount,
    };
    if (partial.event) merged.event = partial.event;
    if (current.partial) {
      if (!opts?.replaceDecks) {
        const byIndex = new Map(current.partial.decks.map((d) => [d.index, d]));
        for (const d of partial.decks) byIndex.set(d.index, d);
        merged.decks = [...byIndex.values()].sort((a, b) => a.index - b.index);
      }
      if (!merged.picklogText && current.partial.picklogText) {
        merged.picklogText = current.partial.picklogText;
        merged.pickCount = current.partial.pickCount;
      }
    }

    const bundleJson = JSON.stringify(merged);
    const values = {
      draftId,
      picklogText: merged.picklogText,
      pickCount: merged.pickCount,
      bundleJson,
    };
    if (!row) {
      const inserted = await db
        .insert(schema.draftCache)
        .values(values)
        .onConflictDoNothing()
        .returning();
      if (inserted.length) return null;
      continue; // 先に別ワーカーが書いた。読み直して合流し直す
    }
    // 旧形式レコードでは bundle_json が NULL の場合がある。SQLでは `= NULL` が
    // 成立しないため、NULL のときは IS NULL で照合する（型は NOT NULL だが、
    // 既存データに合わせて広く扱う）。
    const expectedBundleJson: string | null = row.bundleJson;
    const updated = await db
      .update(schema.draftCache)
      .set({
        picklogText: merged.picklogText,
        pickCount: merged.pickCount,
        bundleJson,
        fetchedAt: new Date(),
      })
      .where(
        and(
          eq(schema.draftCache.draftId, draftId),
          expectedBundleJson === null
            ? isNull(schema.draftCache.bundleJson)
            : eq(schema.draftCache.bundleJson, expectedBundleJson),
        ),
      )
      .returning();
    if (updated.length) return null;
    // 保存値が変わっていた。読み直して合流し直す（完成バンドルなら次周で返す）
  }
  const rows = await db
    .select()
    .from(schema.draftCache)
    .where(eq(schema.draftCache.draftId, draftId));
  return parseCachedBundle(rows[0]?.bundleJson).complete ?? null;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

class FetchStop extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// 17Landsへの取得は1回だけ。403・429・その他のエラーでは自動リトライしない。
async function fetch17Json(path: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`https://www.17lands.com${path}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": STATS_USER_AGENT,
      },
    });
  } catch (e) {
    throw new FetchStop(0, e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) {
    throw new FetchStop(res.status, `HTTP ${res.status}`);
  }
  return (await res.json()) as unknown;
}

// deck_links の各要素からdeck_indexを取り出す（URL文字列・数値・オブジェクトのいずれでも）。
function deckIndicesFromLinks(links: unknown): number[] {
  const out: number[] = [];
  for (const link of asArray(links)) {
    let idx: number | null = null;
    if (typeof link === "number") idx = link;
    else if (typeof link === "string") {
      const m = link.match(/\/deck\/[0-9a-fA-F]{16,}\/(\d+)/) ?? link.match(/(\d+)\/?$/);
      if (m?.[1]) idx = parseInt(m[1], 10);
    } else if (link && typeof link === "object") {
      const r = asRecord(link);
      if (typeof r.deck_index === "number") idx = r.deck_index;
      else if (typeof r.index === "number") idx = r.index;
      else if (typeof r.url === "string") {
        const m = r.url.match(/(\d+)\/?$/);
        if (m?.[1]) idx = parseInt(m[1], 10);
      }
    }
    if (idx !== null && !out.includes(idx)) out.push(idx);
  }
  return out.sort((a, b) => a - b);
}

// デッキJSONの groups＋cards からArena形式デッキリストを組み立てる。
// groups は {Maindeck: [id...], Sideboard: [id...]} 形式と
// [{name, cards: [id...]}] 形式の両方を受ける。
function deckTextFromJson(data: Record<string, unknown>): { text: string; mainCounts: Map<string, number> } {
  const cards = asRecord(data.cards);
  const nameOf = (id: unknown): string => {
    const c = asRecord(cards[String(id)]);
    return asStr(c.name).trim();
  };
  const groupsRaw = data.groups;
  const groupIds = (want: string): unknown[] => {
    if (Array.isArray(groupsRaw)) {
      for (const g of groupsRaw) {
        const gr = asRecord(g);
        if (asStr(gr.name).toLowerCase() === want.toLowerCase()) {
          return asArray(gr.cards ?? gr.card_ids ?? gr.ids);
        }
      }
      return [];
    }
    const groups = asRecord(groupsRaw);
    for (const key of Object.keys(groups)) {
      if (key.toLowerCase() === want.toLowerCase()) return asArray(groups[key]);
    }
    return [];
  };
  const countNames = (ids: unknown[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const id of ids) {
      const name = nameOf(id);
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  };
  const mainCounts = countNames(groupIds("Maindeck"));
  const sideCounts = countNames(groupIds("Sideboard"));
  const lines = ["Deck"];
  for (const [name, n] of mainCounts) lines.push(`${n} ${name}`);
  if (sideCounts.size) {
    lines.push("", "Sideboard");
    for (const [name, n] of sideCounts) lines.push(`${n} ${name}`);
  }
  return { text: lines.join("\n") + "\n", mainCounts };
}

// デッキリストのメインデッキ枚数を数える（判定の40枚下限チェック用）。
export function mainCardCount(deckText: string): number {
  let total = 0;
  for (const n of mainCountsFromDeckText(deckText).values()) total += n;
  return total;
}

function mainCountsFromDeckText(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  let inSide = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.toLowerCase() === "sideboard") inSide = true;
    if (inSide) continue;
    const m = line.match(/^(\d+)\s+(.+)$/);
    if (m) counts.set((m[2] ?? "").trim(), (counts.get((m[2] ?? "").trim()) ?? 0) + parseInt(m[1] ?? "0", 10));
  }
  return counts;
}

// ドラフトJSONをピックログ新形式へ変換する。
function picklogFromDraftJson(data: unknown): { picklogText: string; pickCount: number } {
  const picksRaw = asArray(asRecord(data).picks).map(asRecord);
  const nameOf = (v: unknown) => asStr(asRecord(v).name).trim();
  const picks = [...picksRaw].sort(
    (a, b) => asNum(a.pack_number) - asNum(b.pack_number) || asNum(a.pick_number) - asNum(b.pick_number),
  );
  const lines: string[] = [];
  let count = 0;
  for (const pick of picks) {
    const taken = nameOf(pick.pick);
    if (!taken) continue;
    count += 1;
    const passed = asArray(pick.available).map(nameOf).filter(Boolean);
    const idx = passed.indexOf(taken);
    if (idx >= 0) passed.splice(idx, 1);
    lines.push(`P${asNum(pick.pack_number) + 1}P${asNum(pick.pick_number) + 1} 取: ${taken}`);
    if (passed.length) lines.push(`流: ${passed.join("、")}`);
  }
  return { picklogText: lines.length ? lines.join("\n") + "\n" : "", pickCount: count };
}

function fmtDiffCards(cards: { name: string; count: number }[]): string {
  const shown = cards.slice(0, 6).map((c) => (c.count > 1 ? `${c.name} x${c.count}` : c.name));
  const rest = cards.slice(6).reduce((a, c) => a + c.count, 0);
  return shown.join("、") + (rest > 0 ? `、他${rest}枚` : "");
}

function mainColors(colors: string): string {
  return [...colors].filter((c) => "WUBRG".includes(c)).sort().join("");
}

// ドラフト一式を取得する。取得済みの部分は都度キャッシュへ保存し、
// 途中で失敗しても再実行時は不足分だけを取得する。応答に使うのは完成した
// バンドルだけ（部分バンドルは返さない）。
async function loadDraftBundle(ctx: Ctx, draftId: string): Promise<LoadResult> {
  try {
    return await loadDraftBundleInner(ctx, draftId);
  } catch (e) {
    if (e instanceof BundleKindConflictError) return { error: REAL_KIND_CONFLICT_MSG };
    throw e;
  }
}

async function loadDraftBundleInner(ctx: Ctx, draftId: string): Promise<LoadResult> {
  const db = ctx.db<typeof schema>();
  const cachedRows = await db
    .select()
    .from(schema.draftCache)
    .where(eq(schema.draftCache.draftId, draftId));
  const cachedRow = cachedRows[0];
  const parsed = parseCachedBundle(cachedRow?.bundleJson);
  // モックのキャッシュがある draft_id を実ドラフトとして取り込まない
  // （ピックログ列の流用も含め、モックの内容を実バンドルへ混入させない）。
  if (parsed.mock) return { error: REAL_KIND_CONFLICT_MSG };
  if (parsed.complete) return { bundle: parsed.complete, cached: true };

  const partial: PartialBundle = parsed.partial ?? {
    partial: true,
    decks: [],
    picklogText: cachedRow?.picklogText ?? "",
    pickCount: cachedRow?.pickCount ?? 0,
  };
  if (!Array.isArray(partial.decks)) partial.decks = [];
  if (!partial.picklogText && cachedRow?.picklogText) {
    partial.picklogText = cachedRow.picklogText;
    partial.pickCount = cachedRow.pickCount;
  }

  // 1. イベント結果（派生値だけを保存する）
  // 進行中（provisional）の event は部分バンドルへ保存しない。保存すると、イベント終了後の
  // 再実行でも古い戦績・古いデッキ番号一覧のまま完成してしまうため、終了までは毎回取り直す。
  let event: EventPart;
  if (!partial.event) {
    const detailsJson = asRecord(await fetch17Json(`/data/event_details?draft_id=${draftId}`));
    const metadata = asRecord(detailsJson.metadata);
    const matchResults = asArray(asRecord(detailsJson.details).match_results).map(asRecord);
    const wins = asNum(metadata.wins);
    const losses = asNum(metadata.losses);
    const format = asStr(metadata.format);
    const colors = asStr(metadata.deck_colors);
    let indices = deckIndicesFromLinks(metadata.deck_links);
    if (!indices.length) indices = [0];

    // 試合ごとの使用デッキ（未サイドボード構成 = game_results[0]）と勝敗。
    // アカウント系ID・試合内詳細は取り出さない。
    const usageMap = new Map<number, { wins: number; losses: number }>();
    let lastDeckIndex: number | null = null;
    let incomplete = false;
    for (const match of matchResults) {
      const games = asArray(match.game_results).map(asRecord);
      const first = games[0];
      const di = first && typeof first.deck_index === "number" ? first.deck_index : null;
      if (di === null) continue;
      lastDeckIndex = di;
      if (typeof match.won !== "boolean") {
        incomplete = true;
        continue;
      }
      const u = usageMap.get(di) ?? { wins: 0, losses: 0 };
      if (match.won) u.wins += 1;
      else u.losses += 1;
      usageMap.set(di, u);
    }
    const usage = indices.map((index) => ({
      index,
      wins: usageMap.get(index)?.wins ?? 0,
      losses: usageMap.get(index)?.losses ?? 0,
    }));
    // 進行中：未完了の試合がある、または7勝・3敗のどちらにも達していない。
    const provisional = incomplete || (wins < 7 && losses < 3);

    event = { wins, losses, format, colors, indices, usage, lastDeckIndex, provisional };
    if (!provisional) partial.event = event;
    const done = await savePartial(ctx, draftId, partial);
    if (done) return { bundle: done, cached: true };
  } else {
    event = partial.event;
  }

  // 2. デッキ全件（未取得の分だけ）
  for (const index of event.indices) {
    if (partial.decks.some((d) => d.index === index)) continue;
    const deckJson = asRecord(
      await fetch17Json(`/api/deck/draft/?draft_id=${draftId}&deck_index=${index}`),
    );
    const data = asRecord(deckJson.data ?? deckJson);
    const { text } = deckTextFromJson(data);
    const eventInfo = asRecord(data.event_info);
    partial.decks.push({ index, deckText: text, colors: asStr(eventInfo.deck_colors) || event.colors });
    const done = await savePartial(ctx, draftId, partial);
    if (done) return { bundle: done, cached: true };
  }
  const decks = [...partial.decks].sort((a, b) => a.index - b.index);
  if (!decks.some((d) => d.deckText.trim() !== "Deck")) {
    // 読み取れないデッキを掴んだまま固定しないよう、デッキ部分だけ捨てて
    // 次回の再実行で取り直せるようにする（イベント結果とピックログは残す）。
    partial.decks = [];
    const done = await savePartial(ctx, draftId, partial, { replaceDecks: true });
    if (done) return { bundle: done, cached: true };
    return { error: "デッキリストを読み取れませんでした。URLが自分のドラフトのものか確認してください。" };
  }

  // 3. ドラフト（ピックログ）
  if (!partial.picklogText) {
    const draftJson = await fetch17Json(`/data/draft?draft_id=${draftId}`);
    const converted = picklogFromDraftJson(draftJson);
    partial.picklogText = converted.picklogText;
    partial.pickCount = converted.pickCount;
    const done = await savePartial(ctx, draftId, partial);
    if (done) return { bundle: done, cached: true };
  }
  const { picklogText, pickCount } = partial;

  // 差分サマリー（連続するデッキ間のメインデッキ入れ替え）。
  const diffs: DraftBundle["diffs"] = [];
  for (let i = 1; i < decks.length; i++) {
    const prev = decks[i - 1];
    const cur = decks[i];
    if (!prev || !cur) continue;
    const prevCounts = mainCountsFromDeckText(prev.deckText);
    const curCounts = mainCountsFromDeckText(cur.deckText);
    const out: { name: string; count: number }[] = [];
    const into: { name: string; count: number }[] = [];
    for (const [name, n] of prevCounts) {
      const d = n - (curCounts.get(name) ?? 0);
      if (d > 0) out.push({ name, count: d });
    }
    for (const [name, n] of curCounts) {
      const d = n - (prevCounts.get(name) ?? 0);
      if (d > 0) into.push({ name, count: d });
    }
    const swapped = Math.max(
      out.reduce((a, c) => a + c.count, 0),
      into.reduce((a, c) => a + c.count, 0),
    );
    const colorChanged = mainColors(prev.colors) !== mainColors(cur.colors);
    const major = swapped >= 6 || colorChanged;
    const majorReason = major
      ? [
          swapped >= 6 ? `入れ替え${swapped}枚` : "",
          colorChanged ? `主色 ${prev.colors || "?"}→${cur.colors || "?"}` : "",
        ]
          .filter(Boolean)
          .join("、")
      : "";
    diffs.push({ from: prev.index, to: cur.index, out, into, swapped, major, majorReason });
  }

  const multi = decks.length > 1;
  const summaryLines = multi
    ? event.usage.map((u) => `デッキ${u.index}: ${u.wins}勝${u.losses}敗（${u.wins + u.losses}試合）`)
    : [];
  const diffLines: string[] = [];
  if (multi) {
    for (const d of diffs) {
      diffLines.push(
        d.swapped === 0
          ? `デッキ${d.from}→${d.to}: 入れ替えなし`
          : `デッキ${d.from}→${d.to}: out ${fmtDiffCards(d.out)} / in ${fmtDiffCards(d.into)}`,
      );
      if (d.major) {
        diffLines.push(`大幅な組み直し: デッキ${d.from}→${d.to}（${d.majorReason}）。敗因はデッキごとに帰属させること`);
      }
    }
  }

  const bundle: DraftBundle = {
    kind: "real",
    record: `${event.wins}勝${event.losses}敗`,
    format: event.format,
    colors: event.colors,
    provisional: event.provisional,
    defaultMainDeckIndex:
      event.lastDeckIndex !== null && decks.some((d) => d.index === event.lastDeckIndex)
        ? event.lastDeckIndex
        : (decks[decks.length - 1]?.index ?? 0),
    decks,
    usage: event.usage,
    diffs,
    summaryLines,
    diffLines,
    picklogText,
    pickCount,
  };
  if (event.provisional) {
    // 進行中は完成バンドルとして固定しない。取得済みのデッキとピックログだけを残し、
    // 次回はイベント結果だけを取り直して最終戦績で完成させる。
    const done = await savePartial(ctx, draftId, partial);
    if (done) return { bundle: done, cached: true };
    return { bundle, cached: false };
  }
  const outcome = await writeBundleCas(
    ctx,
    draftId,
    JSON.stringify(bundle),
    picklogText,
    pickCount,
    "real",
  );
  if (outcome.status === "kind-conflict") return { error: REAL_KIND_CONFLICT_MSG };
  if (outcome.status === "exists") {
    const existing = parseCachedBundle(outcome.bundleJson).complete;
    if (existing) return { bundle: existing, cached: true };
    return { error: "キャッシュへの保存が競合しました。" };
  }
  return { bundle, cached: false };
}

// 同じ draft_id への同時実行は1つの取得にまとめる（17Landsへの重複取得を防ぐ）。
const inFlightBundles = new Map<string, Promise<LoadResult>>();

function loadDraftBundleShared(ctx: Ctx, draftId: string): Promise<LoadResult> {
  const existing = inFlightBundles.get(draftId);
  if (existing) return existing;
  const p = loadDraftBundle(ctx, draftId).finally(() => {
    inFlightBundles.delete(draftId);
  });
  inFlightBundles.set(draftId, p);
  return p;
}

// ---- モックドラフト ----
// モックドラフト（site draft）には対戦結果も構築済みデッキも無い。
// プール（ピックした42枚）とピックログを取得し、デッキは利用者が
// デッキ構築UIで組む。取得は実ドラフトと同じくdraft_id単位でキャッシュする。

export interface MockPoolCard {
  index: number;
  name: string;
  image: string;
}

export interface MockBundle {
  mock: true;
  kind: "mock";
  expansion: string;
  pool: MockPoolCard[];
  picklogText: string;
  pickCount: number;
  // Scryfall画像取得が両言語・全ページ完了したか。不完全なバンドルは
  // 完成キャッシュとして固定せず、次回アクセス時にScryfallだけ再試行する。
  imagesComplete: boolean;
  // Scryfallで画像が得られないと確定したカード名（収録なし、または画像なし）。
  // 画像が空でも再試行しない。
  imagesAbsent: string[];
}

type MockLoadResult = { bundle: MockBundle; cached: boolean } | { error: string };

export interface ScryfallImagesResult {
  images: Map<string, string>;
  // セット検索と名前フォールバックの両方が完了した場合だけ true。
  complete: boolean;
  // 名前フォールバックでも画像が得られないと確定したカード名。
  absent: string[];
}

export interface ScryfallRateState {
  lastStartedAt: number | null;
  chain: Promise<void>;
  rateLimitedUntil?: number;
}

export interface ScryfallFetchOptions {
  minIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  rateState?: ScryfallRateState;
}

const defaultScryfallRateState: ScryfallRateState = {
  lastStartedAt: null,
  chain: Promise.resolve(),
};

// Scryfallからカード画像URLの対応表を作る。日本語版を優先し、
// 無いカードは英語版を使う（17Lands側の画像は使わない）。
// 拡張セットと同梱セットを検索し、プールにあって見つからないカードは
// カード名でも検索する（別セット収録のカードを取りこぼさないため）。
// 言語ごとに独立に失敗させる（日本語版の失敗で英語版まで止めない）。
// ただしScryfallの429を受け取った場合は、今回の取得処理全体で追加リクエストを止める。
// Retry-Afterがある場合も今回の処理中には再試行せず、不完全として次回アクセスへ回す。
// すべてのScryfallリクエストは共通のレート制御を通し、開始間隔を最低100ms空ける。
// 取得に失敗しても対応表は返し、complete=false で不完全であることを伝える。
export async function fetchScryfallImages(
  expansion: string,
  fetchFn: typeof fetch = fetch,
  fallbackNames: string[] = [],
  options: ScryfallFetchOptions = {},
): Promise<ScryfallImagesResult> {
  const images = new Map<string, string>();
  // 両面カードは card_faces[] 側に image_uris があるため、そちらも読む。
  const imageOf = (card: Record<string, unknown>): string => {
    const top = asStr(asRecord(card.image_uris).normal).trim();
    if (top) return top;
    for (const faceRaw of asArray(card.card_faces)) {
      const img = asStr(asRecord(asRecord(faceRaw).image_uris).normal).trim();
      if (img) return img;
    }
    return "";
  };
  const headers = {
    Accept: "application/json",
    "User-Agent": "MTGDeckReviewSpace/1.0 (personal deck review)",
  };
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? 100);
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const rateState = options.rateState ?? defaultScryfallRateState;
  let rateLimited = false;
  const parseRetryAfterMs = (
    response: Awaited<ReturnType<typeof fetch>>,
  ): number | null => {
    const responseHeaders = (
      response as { headers?: { get?: (name: string) => string | null } }
    ).headers;
    const value =
      responseHeaders?.get?.("Retry-After") ?? responseHeaders?.get?.("retry-after");
    if (!value) return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const dateMs = Date.parse(value);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - now());
    return null;
  };
  type ScryfallFetchResult =
    | { rateLimited: true }
    | { rateLimited: false; response: Awaited<ReturnType<typeof fetch>> };
  const scryfallFetch = async (url: string): Promise<ScryfallFetchResult> => {
    if (rateLimited) return { rateLimited: true };
    const run = rateState.chain.then(async (): Promise<ScryfallFetchResult> => {
      if (rateLimited) return { rateLimited: true };
      const beforeWait = now();
      if (
        rateState.rateLimitedUntil !== undefined &&
        rateState.rateLimitedUntil > beforeWait
      ) {
        rateLimited = true;
        return { rateLimited: true };
      }
      if (rateState.lastStartedAt !== null) {
        const waitMs = minIntervalMs - (beforeWait - rateState.lastStartedAt);
        if (waitMs > 0) await sleep(waitMs);
      }
      if (rateLimited) return { rateLimited: true };
      const afterWait = now();
      if (
        rateState.rateLimitedUntil !== undefined &&
        rateState.rateLimitedUntil > afterWait
      ) {
        rateLimited = true;
        return { rateLimited: true };
      }
      rateState.lastStartedAt = afterWait;
      const response = await fetchFn(url, { headers });
      if ((response as { status?: number }).status === 429) {
        rateLimited = true;
        const retryAfterMs = parseRetryAfterMs(response);
        if (retryAfterMs !== null) {
          rateState.rateLimitedUntil = now() + retryAfterMs;
        }
      }
      return { rateLimited: false, response };
    });
    rateState.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const expansionCode = expansion.trim().toLowerCase();
  // プレイブースターに複数セットが混ざる場合がある（例: TRKのパックにSDSの
  // Stardatesカードが入る）。拡張コード単独の検索では取りこぼすため、
  // 既知の同梱セットも検索し、残りはカード名でフォールバックする。
  const relatedByExpansion: Record<string, string[]> = { trk: ["sds"] };
  const setCodes = expansionCode
    ? [expansionCode, ...(relatedByExpansion[expansionCode] ?? [])]
    : [];
  const recordCard = (card: Record<string, unknown>) => {
    const name = asStr(card.name).trim();
    const image = imageOf(card);
    if (name && image && !images.has(name)) images.set(name, image);
    // 両面カードの各面の名前でも引けるようにする（プール側の名前が面名の場合）。
    for (const faceRaw of asArray(card.card_faces)) {
      const face = asRecord(faceRaw);
      const faceName = asStr(face.name).trim();
      const faceImage = asStr(asRecord(face.image_uris).normal).trim() || image;
      if (faceName && faceImage && !images.has(faceName)) images.set(faceName, faceImage);
    }
  };
  const fetchSetLang = async (setCode: string, lang: string): Promise<boolean> => {
    try {
      let url: string | null =
        `https://api.scryfall.com/cards/search?q=${encodeURIComponent(`set:${setCode} lang:${lang}`)}&unique=cards`;
      while (url) {
        const fetched = await scryfallFetch(url);
        if (fetched.rateLimited) return false;
        const res = fetched.response;
        // Scryfallの検索404は「該当なし」であり、取得失敗ではない。
        if ((res as { status?: number }).status === 404) return true;
        if (!res.ok) return false;
        const data = asRecord(await res.json());
        for (const cardRaw of asArray(data.data)) recordCard(asRecord(cardRaw));
        if (data.has_more === true) {
          url = asStr(data.next_page) || null;
          if (!url) return false; // 続きがあるはずなのに次ページURLが無い＝不完全
        } else {
          url = null;
        }
      }
      return true;
    } catch {
      return false;
    }
  };
  const escapeName = (name: string) =>
    name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const fetchNamesLang = async (
    names: string[],
    lang: string,
  ): Promise<{ ok: boolean; imagesByName: Map<string, string> }> => {
    const imagesByName = new Map<string, string>();
    let ok = true;
    // カードごとに検索するとリクエストが増えるため、複数カードをOR検索でまとめる。
    const chunkSize = 5;
    for (let i = 0; i < names.length; i += chunkSize) {
      if (rateLimited) {
        ok = false;
        break;
      }
      const chunk = names.slice(i, i + chunkSize);
      const candidatesByName = new Map<
        string,
        { image: string; setRank: number; releasedAt: string }[]
      >();
      const addCandidate = (
        name: string,
        image: string,
        setRank: number,
        releasedAt: string,
      ) => {
        if (!chunk.includes(name) || !image) return;
        const candidates = candidatesByName.get(name) ?? [];
        candidates.push({ image, setRank, releasedAt });
        candidatesByName.set(name, candidates);
      };
      const query = `(${chunk.map((n) => `!"${escapeName(n)}"`).join(" or ")}) lang:${lang}`;
      let url: string | null =
        `https://api.scryfall.com/cards/search?q=${encodeURIComponent(query)}&unique=prints&order=released&dir=desc`;
      try {
        while (url) {
          const fetched = await scryfallFetch(url);
          if (fetched.rateLimited) {
            ok = false;
            url = null;
            break;
          }
          const res = fetched.response;
          if ((res as { status?: number }).status === 404) {
            url = null;
            break;
          }
          if (!res.ok) {
            ok = false;
            url = null;
            break;
          }
          const data = asRecord(await res.json());
          for (const cardRaw of asArray(data.data)) {
            const card = asRecord(cardRaw);
            const setRankRaw = setCodes.indexOf(asStr(card.set).toLowerCase());
            const setRank = setRankRaw >= 0 ? setRankRaw : setCodes.length + 1;
            const releasedAt = asStr(card.released_at);
            const cardName = asStr(card.name).trim();
            if (chunk.includes(cardName)) {
              addCandidate(cardName, imageOf(card), setRank, releasedAt);
            }
            for (const faceRaw of asArray(card.card_faces)) {
              const face = asRecord(faceRaw);
              const faceName = asStr(face.name).trim();
              if (chunk.includes(faceName)) {
                addCandidate(
                  faceName,
                  asStr(asRecord(face.image_uris).normal).trim() || imageOf(card),
                  setRank,
                  releasedAt,
                );
              }
            }
          }
          if (data.has_more === true) {
            url = asStr(data.next_page) || null;
            if (!url) ok = false;
          } else {
            url = null;
          }
        }
      } catch {
        ok = false;
      }
      for (const [name, candidates] of candidatesByName) {
        // 同梱セットの印刷を優先し、次に新しい印刷を選ぶ。
        candidates.sort(
          (a, b) => a.setRank - b.setRank || b.releasedAt.localeCompare(a.releasedAt),
        );
        const image = candidates[0]?.image;
        if (image) imagesByName.set(name, image);
      }
      if (rateLimited) {
        ok = false;
        break;
      }
    }
    return { ok: ok && !rateLimited, imagesByName };
  };

  let jaOk = setCodes.length > 0;
  for (const setCode of setCodes) {
    if (rateLimited) {
      jaOk = false;
      break;
    }
    if (!(await fetchSetLang(setCode, "ja"))) jaOk = false;
  }
  let enOk = setCodes.length > 0 && !rateLimited;
  if (!rateLimited) {
    for (const setCode of setCodes) {
      if (rateLimited) {
        enOk = false;
        break;
      }
      if (!(await fetchSetLang(setCode, "en"))) enOk = false;
    }
  }

  const absent: string[] = [];
  let fallbackComplete = !rateLimited;
  const uniqueFallbackNames = [
    ...new Set(fallbackNames.map((n) => n.trim()).filter(Boolean)),
  ];
  const missingNames = uniqueFallbackNames.filter((name) => !images.has(name));
  if (missingNames.length > 0 && !rateLimited) {
    const jaBatch = await fetchNamesLang(missingNames, "ja");
    for (const [name, image] of jaBatch.imagesByName) images.set(name, image);
    const remainingNames = missingNames.filter((name) => !images.has(name));
    let enBatch: { ok: boolean; imagesByName: Map<string, string> } = {
      ok: true,
      imagesByName: new Map(),
    };
    if (remainingNames.length > 0 && !rateLimited) {
      enBatch = await fetchNamesLang(remainingNames, "en");
      for (const [name, image] of enBatch.imagesByName) images.set(name, image);
    }
    if (!jaBatch.ok || !enBatch.ok || rateLimited) {
      // 日本語版の取得が失敗していた場合は、後で日本語版へ差し替えるため不完全とする。
      // 429の場合も「存在しない」とは確定せず、不完全として次回へ回す。
      fallbackComplete = false;
    } else {
      for (const name of remainingNames) {
        if (!images.has(name)) absent.push(name);
      }
    }
  }
  return { images, complete: jaOk && enOk && fallbackComplete, absent };
}

// モックドラフトJSONからプールとピックログを作る（純関数、テスト対象）。
export function mockBundleFromJson(
  data: unknown,
  images: Map<string, string>,
  imagesComplete = false,
  imagesAbsent: string[] = [],
): MockBundle | null {
  const root = asRecord(data);
  const picksRaw = asArray(root.picks).map(asRecord);
  if (!picksRaw.length) return null;
  const picks = [...picksRaw].sort(
    (a, b) => asNum(a.pack_number) - asNum(b.pack_number) || asNum(a.pick_number) - asNum(b.pick_number),
  );
  const pool: MockPoolCard[] = [];
  for (const pick of picks) {
    const name = asStr(asRecord(pick.pick).name).trim();
    if (!name) continue;
    pool.push({ index: pool.length, name, image: images.get(name) ?? "" });
  }
  if (!pool.length) return null;
  const converted = picklogFromDraftJson(data);
  const poolNames = new Set(pool.map((c) => c.name));
  const emptyNames = new Set(pool.filter((c) => !c.image).map((c) => c.name));
  const absent = [
    ...new Set(
      imagesAbsent
        .map((n) => n.trim())
        .filter((n) => poolNames.has(n) && emptyNames.has(n)),
    ),
  ];
  return {
    mock: true,
    kind: "mock",
    expansion: asStr(root.expansion),
    pool,
    picklogText: converted.picklogText,
    pickCount: converted.pickCount,
    imagesComplete,
    imagesAbsent: absent,
  };
}

// キャッシュ済みモックバンドルの形を検証する。不正な形なら null を返し、
// キャッシュミスとして取得し直す（壊れたキャッシュを正常扱いで返し続けない）。
// imagesComplete / imagesAbsent の無い旧形式バンドルは、画像が空のカードが
// 残っていれば不完全として扱い、Scryfall再試行で回復させる。
function parseMockBundle(json: string | null | undefined): MockBundle | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (parsed.mock !== true && parsed.kind !== "mock") return null;
    if (typeof parsed.expansion !== "string") return null;
    if (typeof parsed.picklogText !== "string") return null;
    if (
      typeof parsed.pickCount !== "number" ||
      !Number.isInteger(parsed.pickCount) ||
      parsed.pickCount < 0
    ) {
      return null;
    }
    if (!Array.isArray(parsed.pool) || parsed.pool.length === 0) return null;
    const seen = new Set<number>();
    const pool: MockPoolCard[] = [];
    for (const entry of parsed.pool) {
      const card = asRecord(entry);
      if (
        typeof card.index !== "number" ||
        !Number.isInteger(card.index) ||
        card.index < 0 ||
        seen.has(card.index)
      ) {
        return null;
      }
      if (typeof card.name !== "string" || !card.name.trim()) return null;
      if (typeof card.image !== "string") return null;
      seen.add(card.index);
      pool.push({ index: card.index, name: card.name, image: card.image });
    }
    if (parsed.pickCount !== pool.length) return null;
    let imagesAbsent: string[] = [];
    if (Object.prototype.hasOwnProperty.call(parsed, "imagesAbsent")) {
      if (
        !Array.isArray(parsed.imagesAbsent) ||
        parsed.imagesAbsent.some((v) => typeof v !== "string")
      ) {
        return null;
      }
      imagesAbsent = parsed.imagesAbsent.map((v) => v.trim()).filter(Boolean);
    }
    const emptyNames = new Set(pool.filter((c) => !c.image.trim()).map((c) => c.name));
    imagesAbsent = [...new Set(imagesAbsent.filter((n) => emptyNames.has(n)))];
    const absentSet = new Set(imagesAbsent);
    const allImagesResolved = pool.every((c) => c.image.trim() || absentSet.has(c.name));
    return {
      mock: true,
      kind: "mock",
      expansion: parsed.expansion,
      pool,
      picklogText: parsed.picklogText,
      pickCount: parsed.pickCount,
      imagesComplete: parsed.imagesComplete === true && allImagesResolved,
      imagesAbsent,
    };
  } catch {
    return null;
  }
}

async function loadMockBundle(ctx: Ctx, draftId: string): Promise<MockLoadResult> {
  const db = ctx.db<typeof schema>();
  const cachedRows = await db
    .select()
    .from(schema.draftCache)
    .where(eq(schema.draftCache.draftId, draftId));
  const cachedRow = cachedRows[0];
  // 実ドラフトのキャッシュがある draft_id をモックで上書きしない。
  if (bundleKindOfJson(cachedRow?.bundleJson, cachedRow?.picklogText) === "real") {
    return { error: MOCK_KIND_CONFLICT_MSG };
  }
  const cached = parseMockBundle(cachedRow?.bundleJson);
  if (cached) {
    if (cached.imagesComplete) return { bundle: cached, cached: true };
    // 画像取得が不完全なまま固定しない。17Landsへは再取得せず、
    // Scryfallだけ再試行して画像を補う（拡張コードが無い場合は再試行できない）。
    if (!cached.expansion) return { bundle: cached, cached: true };
    const retried = await fetchScryfallImages(cached.expansion, fetch, [
      ...new Set(cached.pool.map((c) => c.name)),
    ]);
    const pool = cached.pool.map((c) => ({
      ...c,
      // 完全取得できた場合は日本語優先で作り直した対応表を正とし、
      // 不完全な場合は既存画像を残しつつ不足分を補う。
      image: retried.complete
        ? (retried.images.get(c.name) ?? "")
        : (retried.images.get(c.name) ?? c.image),
    }));
    const poolNames = new Set(pool.map((c) => c.name));
    const absentSet = new Set<string>();
    for (const name of retried.absent) {
      if (poolNames.has(name)) absentSet.add(name);
    }
    if (!retried.complete) {
      // 不完全な再試行では、以前に確定した「画像なし」を落とさない。
      for (const name of cached.imagesAbsent) {
        if (poolNames.has(name)) absentSet.add(name);
      }
    }
    for (const c of pool) {
      if (c.image) absentSet.delete(c.name);
    }
    const updated: MockBundle = {
      ...cached,
      pool,
      imagesComplete: retried.complete,
      imagesAbsent: [...absentSet],
    };
    const outcome = await writeBundleCas(
      ctx,
      draftId,
      JSON.stringify(updated),
      updated.picklogText,
      updated.pickCount,
      "mock",
    );
    if (outcome.status === "kind-conflict") return { error: MOCK_KIND_CONFLICT_MSG };
    if (outcome.status === "exists") {
      const existing = parseMockBundle(outcome.bundleJson);
      if (existing) return { bundle: existing, cached: true };
    }
    return { bundle: updated, cached: true };
  }

  const json = await fetch17Json(`/data/site_draft_replay?draft_id=${draftId}`);
  const provisional = mockBundleFromJson(json, new Map());
  if (!provisional) {
    return { error: "モックドラフトのピックを読み取れませんでした。URLが正しいか確認してください。" };
  }
  const expansion = provisional.expansion;
  const fetched = expansion
    ? await fetchScryfallImages(expansion, fetch, [
        ...new Set(provisional.pool.map((c) => c.name)),
      ])
    : { images: new Map<string, string>(), complete: false, absent: [] as string[] };
  const bundle = mockBundleFromJson(json, fetched.images, fetched.complete, fetched.absent);
  if (!bundle) {
    return { error: "モックドラフトのピックを読み取れませんでした。URLが正しいか確認してください。" };
  }
  const outcome = await writeBundleCas(
    ctx,
    draftId,
    JSON.stringify(bundle),
    bundle.picklogText,
    bundle.pickCount,
    "mock",
  );
  if (outcome.status === "kind-conflict") return { error: MOCK_KIND_CONFLICT_MSG };
  if (outcome.status === "exists") {
    const existing = parseMockBundle(outcome.bundleJson);
    if (existing) return { bundle: existing, cached: true };
    return { error: "キャッシュへの保存が競合しました。時間を置いて再試行してください。" };
  }
  return { bundle, cached: false };
}

const inFlightMockBundles = new Map<string, Promise<MockLoadResult>>();

function loadMockBundleShared(ctx: Ctx, draftId: string): Promise<MockLoadResult> {
  const existing = inFlightMockBundles.get(draftId);
  if (existing) return existing;
  const p = loadMockBundle(ctx, draftId).finally(() => {
    inFlightMockBundles.delete(draftId);
  });
  inFlightMockBundles.set(draftId, p);
  return p;
}

const basicsSchema = z.object({
  W: z.number().int().min(0).max(40).default(0),
  U: z.number().int().min(0).max(40).default(0),
  B: z.number().int().min(0).max(40).default(0),
  R: z.number().int().min(0).max(40).default(0),
  G: z.number().int().min(0).max(40).default(0),
});

// 自動判定: 判定パケットから判定文とピックレビューを生成する。
// ドラフト＋デッキごとに1回だけ生成して保存し、同じURLの再入力では
// 保存済みの判定を返す（再生成は force のときだけ）。
const judgeOutputSchema = z.object({
  judgment: z.string().min(100),
  pickReview: z.string().min(100),
});

const judgeResponse = z.object({
  ok: z.boolean(),
  judgment: z.string(),
  pickReview: z.string(),
  cached: z.boolean(),
  reviewId: z.number(),
  error: z.string(),
  // この判定の生成に使ったパケット本文（保存済み判定の根拠表示用）。
  // パケット保存導入前の判定で材料も一致しない場合は空文字。
  packet: z.string(),
});
type JudgeResult = z.infer<typeof judgeResponse>;

const JUDGE_SYSTEM = `あなたはMTGリミテッド（ドラフト）のデッキレビュー担当です。与えられる判定パケットの数値と事実だけに基づいて判定してください。パケットに無いカード性能や数値を創作しないこと。カード名はパケット中の日本語名を使うこと。GIH差3pp未満は誤差の範囲として断定せず、サンプル数の小さい数値にはその旨を添えること。マナの評価はパケットのマナ源・ピップ数（基本土地でない土地のproduced_mana込み）に基づいて行うこと。

パケットに環境プロファイル（アーキタイプ別勝率・環境速度）がある場合の読み方:
- アーキタイプ別勝率は色選択自体の評価に使ってよいが、自己選択バイアス（強いカードを引いた人ほどその色に寄る）を含むため、数%程度の差を色の優劣と断定しないこと。母数（試合数）の小さいアーキタイプは特に割り引くこと
- 環境速度はデッキのカーブと突き合わせて評価すること。速い環境では2マナ生物など序盤の展開と、7ターン以内に終わる試合で使えない重いカードの割引を重く見る。遅い環境では除去の質とアドバンテージ源を重く見る。平均ターン数だけでなく分布（7ターン以内・11ターン以上の割合）があればそれも根拠にすること
- カード行の色別GIH（○○GIH）はデッキ分析（構築・組み直し案）の材料にのみ使い、ピックレビューの根拠にしないこと。色別GIHは全体GIHと母数が異なるため、両者を単純比較しないこと。ピックの評価は全体GIHと提示場面の集計に基づくこと
- 環境プロファイルが無い、または保持データのない項目が静的事前計算で代替されている場合は、その旨を踏まえて断定を弱めること
- カード行とトロフィー定番の「トロフィー採用率」は、トロフィーデッキの中でそのカードが採用されていた割合（静的事前計算、公開データセット由来）である。17Landsの%GP（play_rate）とは定義が異なり、100%に近い値にはならない。勝者だけの標本のため「低い＝弱い」ではなく「勝ちデッキで選ばれていない」と読むこと
- カード行のGIHには母数（n=）が併記される。母数の小さいカードのGIHは割り引いて読むこと。「静的」と付いた数値は公開データセット由来の静的事前計算の値で、17Lands取得値とは母集団・時点が異なるため、取得値と単純比較しないこと。全体GIHと色別GIHの出典は独立しており、全体GIHが取得値でも色別GIHに「(静的)」が付くカードがある。n=不明の行は母数が分からないものとして扱うこと

どちらもMarkdownで書くこと。表示側で構造化して描画するため、次の書式を守ること:
- 見出し（##、###）で話題や評価項目を明確に区切る
- 重要な結論・数値・判断基準は太字（**...**）で目立たせる
- 複数の項目や手順は箇条書き・番号付きリストで整理する
- 数値の比較や一覧は表（| 項目 | 評価 | 根拠 | の形式）を使う
- 補足説明や注意事項（サンプル数の小ささ等）は引用（> ...）で本文と分ける
- 過度に装飾せず、情報の重要度に応じて書式にメリハリをつける。内容の深さは落とさない

judgment（判定文）は次の構成で書くこと:
- ## 総合評価: レター評価（A/B/C/D帯）と一文の要約。レター評価は太字にする
- ## 項目別評価: カードパワー／カーブ／インタラクション／シナジー／マナ／フィニッシャーを表（項目・評価・根拠）で示す。根拠にはパケットの数値とトロフィー中央値との差を入れる
- ## 勝敗の切り分け: 構築の問題か、ピックの問題か、運か。複数デッキ使用時はデッキごとの戦績にも触れる。戦績がモックドラフト（対戦結果なし）の場合は、勝敗の切り分けは対象外としてその旨を一文で述べ、構築評価とピック評価に寄せる
- ## 組み直し案: サイドボードとの具体的な入替をカード名で示す。スプラッシュの是非はマナ源の数で判断する
- ## 次回への持ち帰り: 次のドラフトで使える具体的なピック基準を3点まで、番号付きリストで

pickReview（ピックレビュー）は次の構成で書くこと:
- ## 結論: 除去不足などの主因が「提示の少なさ」か「流した判断」かを、除去の提示場面数（取った場面・流した場面）を分母にして切り分ける。提示場面の数値は太字にする。旗の件数だけで主因を断定しない
- ## 本当の失点: 旗立てピックを中心に、GIH差の大きいものから箇条書きで
- ## 次回基準: 数値で示せる基準（2マナ生物の枚数、除去の目安、トリックの扱い、スプラッシュの条件）を箇条書きで

どちらも日本語で書くこと。`;

export function packetHashOf(packet: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < packet.length; i++) {
    h ^= packet.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // 32bitハッシュ単独では衝突の余地があるため、長さも併せて材料の同一性を見る。
  return `${(h >>> 0).toString(16).padStart(8, "0")}-${packet.length}`;
}

interface JudgeArgs {
  draftId: string;
  deckIndex: number;
  packet: string;
  deckText: string;
  record: string;
  picklogText: string;
  pickFlags: string;
  deckSummary: string;
  diffSummary: string;
  reviewDate: string;
  force: boolean;
}

// 判定を履歴へ自動保存する。同じドラフト＋デッキの履歴が1件だけになることは、
// reviews の部分一意インデックス（draft_id <> ''）がDB側で保証する。
// 保存は「judgments の現在の世代（generation と完了時刻）が、保存対象の判定の
// 世代と一致する場合だけ」行う。この条件はUPSERT文自体のWHEREに含めるため、
// 確認と書き込みの間に別ワーカーが新しい判定を確定させても、古い世代の
// 内容で履歴を上書きすることはない（1文で原子的に判定される）。
// 世代が進んでいて書けなかった場合は null を返し、呼び出し側は最新を読み直す。
async function syncReviewForJudgment(
  ctx: Ctx,
  args: JudgeArgs,
  judgment: string,
  pickReview: string,
  generation: number,
  completedAt: Date,
): Promise<number | null> {
  const db = ctx.db<typeof schema>();
  const completedAtMs = completedAt.getTime();
  const guard = sql`EXISTS (SELECT 1 FROM judgments WHERE draft_id = ${args.draftId} AND deck_index = ${args.deckIndex} AND generation = ${generation} AND created_at = ${completedAtMs})`;
  const res = await db.run(sql`
    INSERT INTO reviews (draft_id, deck_index, review_date, record, deck_text, judgment, pick_review, picklog_text, pick_flags, deck_summary, diff_summary, created_at)
    SELECT ${args.draftId}, ${args.deckIndex}, ${args.reviewDate}, ${args.record}, ${args.deckText}, ${judgment}, ${pickReview}, ${args.picklogText}, ${args.pickFlags}, ${args.deckSummary}, ${args.diffSummary}, ${Date.now()}
    WHERE ${guard}
    ON CONFLICT (draft_id, deck_index) WHERE draft_id <> '' DO UPDATE SET
      review_date = excluded.review_date,
      record = excluded.record,
      deck_text = excluded.deck_text,
      judgment = excluded.judgment,
      pick_review = excluded.pick_review,
      picklog_text = excluded.picklog_text,
      pick_flags = excluded.pick_flags,
      deck_summary = excluded.deck_summary,
      diff_summary = excluded.diff_summary
    WHERE ${guard}
  `);
  // db.run() の戻り値は libsql の ResultSet で、rowsAffected に
  // INSERT/UPDATE で影響を受けた行数が入る（型定義と実DBで確認済み）。
  // 世代条件が不成立なら0件になり、その場合は書けていない。
  if (res.rowsAffected === 0) return null;
  const [row] = await db
    .select({ id: schema.reviews.id })
    .from(schema.reviews)
    .where(
      and(eq(schema.reviews.draftId, args.draftId), eq(schema.reviews.deckIndex, args.deckIndex)),
    )
    .limit(1);
  if (!row) throw new Error("履歴の保存に失敗しました");
  return row.id;
}

// 生成の排他はDB側の主張（judgments.state）で行う。複数ワーカーから同時に
// 呼ばれても、主張を取れた1つだけが推論を実行する。主張が古くなった
// （生成側が落ちた等）場合は引き継ぐ。待つ側は生成完了まで待って保存済みを返す。
const CLAIM_TTL_MS = 5 * 60 * 1000;
// 推論のタイムアウト（180秒）より長く待つ。短いと、生成側が正常に終わる直前に
// 待つ側だけが先に諦めてしまう。
const WAIT_DEADLINE_MS = 200 * 1000;

type JudgmentRow = typeof schema.judgments.$inferSelect;

async function readJudgment(
  ctx: Ctx,
  draftId: string,
  deckIndex: number,
): Promise<JudgmentRow | undefined> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.judgments)
    .where(
      and(eq(schema.judgments.draftId, draftId), eq(schema.judgments.deckIndex, deckIndex)),
    );
  return rows[0];
}

// 主張を取る。取れたら { claimTime, hadJudgment, priorCreatedAt, priorGeneration } を返し、取れなければ null。
// hadJudgment は、主張前に生成済みの判定があったか（失敗時の復旧方法が変わる）。
// priorCreatedAt は主張前の行の時刻で、失敗時に「判定の完了時刻」へ戻すために使う。
// priorGeneration は主張前の生成通し番号で、完了時に +1 して新しい生成を識別する。
async function tryClaimJudgment(
  ctx: Ctx,
  args: JudgeArgs,
  row: JudgmentRow | undefined,
): Promise<{
  claimTime: Date;
  hadJudgment: boolean;
  priorCreatedAt: Date | null;
  priorGeneration: number;
} | null> {
  const db = ctx.db<typeof schema>();
  const claimTime = new Date();
  if (!row) {
    const inserted = await db
      .insert(schema.judgments)
      .values({
        draftId: args.draftId,
        deckIndex: args.deckIndex,
        state: "generating",
        generation: 0,
        packetHash: packetHashOf(args.packet),
        judgment: "",
        pickReview: "",
        createdAt: claimTime,
      })
      .onConflictDoNothing()
      .returning();
    return inserted.length > 0
      ? { claimTime, hadJudgment: false, priorCreatedAt: null, priorGeneration: 0 }
      : null;
  }
  const staleGenerating =
    row.state === "generating" && Date.now() - row.createdAt.getTime() > CLAIM_TTL_MS;
  if (row.state !== "done" && !staleGenerating) return null;
  // 読み取った状態・時刻と一致する場合だけ主張へ移す（条件付き更新）。
  const updated = await db
    .update(schema.judgments)
    .set({ state: "generating", createdAt: claimTime })
    .where(
      and(
        eq(schema.judgments.draftId, args.draftId),
        eq(schema.judgments.deckIndex, args.deckIndex),
        eq(schema.judgments.state, row.state),
        eq(schema.judgments.createdAt, row.createdAt),
      ),
    )
    .returning();
  return updated.length > 0
    ? {
        claimTime,
        hadJudgment: row.judgment !== "",
        priorCreatedAt: row.createdAt,
        priorGeneration: row.generation,
      }
    : null;
}

async function runJudge(ctx: Ctx, args: JudgeArgs): Promise<JudgeResult> {
  const fail = (error: string): JudgeResult => ({
    ok: false,
    judgment: "",
    pickReview: "",
    cached: false,
    reviewId: 0,
    error,
    packet: "",
  });
  const db = ctx.db<typeof schema>();
  const deadline = Date.now() + WAIT_DEADLINE_MS;
  const packetHash = packetHashOf(args.packet);
  // force の受け入れ判定の基準: 最初に読んだ時点の生成通し番号（generation）。
  // 判定文の内容で比べると、再生成結果が前回と同文の場合に完了を認識できない。
  // 時刻で比べると、同じミリ秒の完了や失敗時の復旧を誤認する。生成ごとに
  // 増える通し番号なら、内容や時刻によらず「開始後に完了した生成」を識別できる。
  let baselineGeneration: number | null | undefined;
  while (true) {
    const row = await readJudgment(ctx, args.draftId, args.deckIndex);
    if (baselineGeneration === undefined) {
      baselineGeneration = row ? row.generation : null;
    }
    // 保存済み判定を返してよいのは、材料（パケット）が同じ場合だけ。
    // 進行中イベントの戦績確定やデータ更新でパケットが変われば作り直す。
    // force の場合は、この呼び出しの開始後に完了した生成だけを受け入れる
    // （同時forceで待つ側が、相手の再生成を受け取って二重生成を避けるため。
    // 相手の生成が失敗して旧判定が復旧した場合は通し番号が変わらないので
    // 受け入れず、自分で生成する）。
    const forceSatisfied =
      !args.force ||
      baselineGeneration === null ||
      (row !== undefined && row.generation !== baselineGeneration);
    const acceptable =
      row && row.state === "done" && row.judgment && row.packetHash === packetHash && forceSatisfied;
    if (acceptable) {
      // パケット保存導入前の判定でも、材料（ハッシュ）が一致する場合は
      // 今回のパケットが当時の根拠そのものなので、補完して保存する。
      if (!row.packet) {
        await db
          .update(schema.judgments)
          .set({ packet: args.packet })
          .where(
            and(
              eq(schema.judgments.draftId, args.draftId),
              eq(schema.judgments.deckIndex, args.deckIndex),
              eq(schema.judgments.generation, row.generation),
              eq(schema.judgments.createdAt, row.createdAt),
            ),
          );
      }
      const reviewId = await syncReviewForJudgment(
        ctx,
        args,
        row.judgment,
        row.pickReview,
        row.generation,
        row.createdAt,
      );
      if (reviewId === null) {
        // 読み取り後に別ワーカーが新しい判定を確定させた。古い内容を返さず、
        // 最新の状態を読み直してそちらに従う。
        if (Date.now() > deadline) {
          return fail("判定中です。少し待ってから再試行してください。");
        }
        continue;
      }
      return {
        ok: true,
        judgment: row.judgment,
        pickReview: row.pickReview,
        cached: true,
        reviewId,
        error: "",
        packet: row.packet ?? args.packet,
      };
    }
    const claim = await tryClaimJudgment(ctx, args, row);
    if (claim) {
      let out: z.infer<typeof judgeOutputSchema>;
      const inferenceStartedAt = Date.now();
      // 初回失敗と再試行成功を比較できるよう、識別情報と所要時間を
      // サーバーログへ残す。判定本文や個人情報は含めない。
      const logJudge = (event: string, extra: Record<string, unknown> = {}) => {
        // ログ出力の失敗が判定処理やclaim解放に影響しないよう隔離する
        try {
          console.error(
            JSON.stringify({
              scope: "judge",
              event,
              draftId: args.draftId,
              deckIndex: args.deckIndex,
              force: args.force,
              packetChars: args.packet.length,
              durationMs: Date.now() - inferenceStartedAt,
              ...extra,
            }),
          );
        } catch {
          // ログは観測用。失敗しても判定を止めない
        }
      };
      logJudge("inference_start");
      try {
        out = await ctx.inference.complete(args.packet, {
          schema: judgeOutputSchema,
          system: JUDGE_SYSTEM,
          timeout_secs: 180,
        });
        logJudge("inference_success");
      } catch (err) {
        logJudge("inference_failure", {
          errorName: err instanceof Error ? err.name : typeof err,
          errorMessage: err instanceof Error ? err.message : String(err),
          errorStack: err instanceof Error ? err.stack : undefined,
        });
        // 主張を解放する。生成済みの判定があった場合はそれを残す。
        if (claim.hadJudgment) {
          await db
            .update(schema.judgments)
            .set({ state: "done", createdAt: claim.priorCreatedAt ?? claim.claimTime })
            .where(
              and(
                eq(schema.judgments.draftId, args.draftId),
                eq(schema.judgments.deckIndex, args.deckIndex),
                eq(schema.judgments.state, "generating"),
                eq(schema.judgments.createdAt, claim.claimTime),
              ),
            );
        } else {
          await db
            .delete(schema.judgments)
            .where(
              and(
                eq(schema.judgments.draftId, args.draftId),
                eq(schema.judgments.deckIndex, args.deckIndex),
                eq(schema.judgments.state, "generating"),
                eq(schema.judgments.createdAt, claim.claimTime),
              ),
            );
        }
        return fail("判定の生成に失敗しました。時間を置いて再試行してください。");
      }
      const completedAt = new Date();
      const completed = await db
        .update(schema.judgments)
        .set({
          state: "done",
          generation: claim.priorGeneration + 1,
          packetHash,
          // 生成に使ったパケット本文を判定と一緒に保存する。保持するのは
          // 現在の1世代のみで、再判定時に判定と一緒に置き換わる。
          packet: args.packet,
          judgment: out.judgment,
          pickReview: out.pickReview,
          createdAt: completedAt,
        })
        .where(
          and(
            eq(schema.judgments.draftId, args.draftId),
            eq(schema.judgments.deckIndex, args.deckIndex),
            eq(schema.judgments.state, "generating"),
            eq(schema.judgments.createdAt, claim.claimTime),
          ),
        )
        .returning();
      if (completed.length === 0) {
        // 生成中に主張が引き継がれていた。自分の生成結果で上書きせず、
        // 保存済みの状態を読み直してそちらに従う。
        if (Date.now() > deadline) {
          return fail("判定中です。少し待ってから再試行してください。");
        }
        continue;
      }
      const reviewId = await syncReviewForJudgment(
        ctx,
        args,
        out.judgment,
        out.pickReview,
        claim.priorGeneration + 1,
        completedAt,
      );
      if (reviewId === null) {
        // 確定後に別ワーカーがさらに新しい判定を確定させた。履歴は新しい
        // 世代に揃っているため、自分の結果で上書きせず最新を読み直す。
        if (Date.now() > deadline) {
          return fail("判定中です。少し待ってから再試行してください。");
        }
        continue;
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        judgment: out.judgment,
        pickReview: out.pickReview,
        cached: false,
        reviewId,
        error: "",
        packet: args.packet,
      };
    }
    // 別ワーカーが生成中。完了を待って保存済みの判定を返す。
    if (Date.now() > deadline) {
      return fail("判定中です。少し待ってから再試行してください。");
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// 同一プロセス内の同時判定は1回にまとめる高速経路。複数ワーカー間の排他は
// 上のDB主張が担い、このMapはプロセス内に限られる。
const inFlightJudges = new Map<string, Promise<JudgeResult>>();

function judgeShared(ctx: Ctx, args: JudgeArgs): Promise<JudgeResult> {
  // force の有無と材料（パケット）が違う呼び出しは相乗りさせない。
  // 相乗りすると、別パケットの再判定が生成中の判定に吸収されて消えるため。
  const key = `${args.draftId}:${args.deckIndex}:${args.force ? "force" : "auto"}:${packetHashOf(args.packet)}`;
  const existing = inFlightJudges.get(key);
  if (existing) return existing;
  const p = runJudge(ctx, args).finally(() => {
    inFlightJudges.delete(key);
  });
  inFlightJudges.set(key, p);
  return p;
}

export const Actions = {
  listReviews: defineAction({
    description: "保存済みレビューを新しい順に一覧する（初回は2026-12-20のサンプルを履歴第1号として入れる）。",
    request: z.object({}),
    response: z.object({ reviews: z.array(reviewSchema) }),
    async handler(ctx) {
      await ensureSeed(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.reviews).orderBy(desc(schema.reviews.id));
      // 保存済み判定のパケット本文を履歴へ添える（判定時点の根拠表示用）。
      const judgmentRows = await db
        .select({
          draftId: schema.judgments.draftId,
          deckIndex: schema.judgments.deckIndex,
          packet: schema.judgments.packet,
        })
        .from(schema.judgments);
      const packetByKey = new Map(
        judgmentRows.map((j) => [`${j.draftId}:${j.deckIndex}`, j.packet ?? ""]),
      );
      return {
        reviews: rows.map((r) => ({
          id: r.id,
          deckText: r.deckText,
          record: r.record,
          picklogText: r.picklogText,
          pickFlags: r.pickFlags,
          pickReview: r.pickReview,
          judgment: r.judgment,
          deckIndex: r.deckIndex,
          deckSummary: r.deckSummary,
          diffSummary: r.diffSummary,
          reviewDate: r.reviewDate,
          judgmentPacket: r.draftId
            ? (packetByKey.get(`${r.draftId}:${r.deckIndex}`) ?? "")
            : "",
        })),
      };
    },
  }),

  fetchDraft: defineAction({
    description:
      "17Landsのドラフト／デッキ／イベント結果URLから、イベント結果・デッキ全件・ピックログをサーバー側で取得する（draft_id単位でキャッシュし、取得済みの部分は再取得しない）。",
    request: z.object({ url: z.string().trim().min(1).max(500) }),
    response: fetchDraftResponse,
    async handler(ctx, args): Promise<FetchDraftResult> {
      const retryGuide = "時間を置いて再試行してください。";
      const fail = (error: string): FetchDraftResult => ({
        ok: false,
        draftId: "",
        cached: false,
        error,
        record: "",
        format: "",
        colors: "",
        provisional: false,
        mainDeckIndex: -1,
        mainDeckSpecified: false,
        decks: [],
        usage: [],
        diffs: [],
        summaryLines: [],
        diffLines: [],
        picklogText: "",
        pickCount: 0,
      });
      const ref = extractDraftRef(args.url);
      if (!ref) {
        return fail(
          "URLからdraft_idを読み取れませんでした。https://www.17lands.com/deck/<draft_id>/2 、/details/<draft_id> 、/draft/<draft_id>/1/1 のいずれか、またはdraft_id単体を貼ってください。" +
            retryGuide,
        );
      }
      if (ref.mock) {
        return fail(
          "これはモックドラフトのURLです。「モックドラフト」タブで取得してください。" + retryGuide,
        );
      }
      const { draftId, deckIndex: specifiedIndex } = ref;
      const respond = (bundle: DraftBundle, cached: boolean): FetchDraftResult => {
        const specified =
          specifiedIndex !== null && bundle.decks.some((d) => d.index === specifiedIndex);
        return {
          ok: true,
          draftId,
          cached,
          error: "",
          record: bundle.record,
          format: bundle.format,
          colors: bundle.colors,
          provisional: bundle.provisional,
          mainDeckIndex: specified ? (specifiedIndex as number) : bundle.defaultMainDeckIndex,
          mainDeckSpecified: specified,
          decks: bundle.decks,
          usage: bundle.usage,
          diffs: bundle.diffs,
          summaryLines: bundle.summaryLines,
          diffLines: bundle.diffLines,
          picklogText: bundle.picklogText,
          pickCount: bundle.pickCount,
        };
      };

      try {
        const result = await loadDraftBundleShared(ctx, draftId);
        if ("error" in result) return fail(result.error + retryGuide);
        return respond(result.bundle, result.cached);
      } catch (e) {
        const now = new Intl.DateTimeFormat("ja-JP", {
          timeZone: "Asia/Tokyo",
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date());
        if (e instanceof FetchStop) {
          const hint =
            e.status === 404
              ? "このdraft_idのドラフトが見つかりませんでした。URLが正しいか確認してください。"
              : e.status === 403 || e.status === 429
                ? "17Lands側で接続が制限されています。時間をおいてから再試行してください（自動リトライはしていません）。"
                : "17Landsから取得できませんでした。";
          return fail(
            `${hint}取得済みの部分は保存されているため、再試行時は不足分だけを取得します。（${e.message}、${now}）${retryGuide}`,
          );
        }
        return fail(`取得中にエラーが起きました（${now}）。${retryGuide}`);
      }
    },
  }),


  fetchMockDraft: defineAction({
    description:
      "17Landsのモックドラフト（site_draft_replay）URLからプールとピックログをサーバー側で取得する（draft_id単位でキャッシュ）。カード画像はScryfallの日本語版を優先し、無い場合は英語版を使う。",
    request: z.object({ url: z.string().trim().min(1).max(500) }),
    response: z.object({
      ok: z.boolean(),
      draftId: z.string(),
      cached: z.boolean(),
      error: z.string(),
      expansion: z.string(),
      pool: z.array(
        z.object({ index: z.number(), name: z.string(), image: z.string() }),
      ),
      picklogText: z.string(),
      pickCount: z.number(),
    }),
    async handler(ctx, args) {
      const fail = (error: string) => ({
        ok: false,
        draftId: "",
        cached: false,
        error,
        expansion: "",
        pool: [],
        picklogText: "",
        pickCount: 0,
      });
      const ref = extractDraftRef(args.url);
      if (!ref) {
        return fail(
          "URLからdraft_idを読み取れませんでした。https://www.17lands.com/site_draft_replay/<draft_id>/1/1 の形式で貼ってください。",
        );
      }
      if (!ref.mock) {
        return fail(
          "これはモックドラフトのURLではありません。「モックドラフト」タブでは site_draft_replay のURLだけを受け付けます。実ドラフトは「レビュー作成」タブで取得してください。",
        );
      }
      try {
        const result = await loadMockBundleShared(ctx, ref.draftId);
        if ("error" in result) return fail(result.error);
        return {
          ok: true,
          draftId: ref.draftId,
          cached: result.cached,
          error: "",
          expansion: result.bundle.expansion,
          pool: result.bundle.pool,
          picklogText: result.bundle.picklogText,
          pickCount: result.bundle.pickCount,
        };
      } catch (e) {
        const now = new Intl.DateTimeFormat("ja-JP", {
          timeZone: "Asia/Tokyo",
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date());
        if (e instanceof FetchStop) {
          const hint =
            e.status === 404
              ? "このdraft_idのモックドラフトが見つかりませんでした。URLが正しいか確認してください。"
              : e.status === 403 || e.status === 429
                ? "17Lands側で接続が制限されています。時間をおいてから再試行してください（自動リトライはしていません）。"
                : "17Landsから取得できませんでした。";
          return fail(`${hint}（${e.message}、${now}）時間を置いて再試行してください。`);
        }
        return fail(`取得中にエラーが起きました（${now}）。時間を置いて再試行してください。`);
      }
    },
  }),

  getMockDeck: defineAction({
    description: "モックドラフトのデッキ構築状態（サイド割当と基本地形枚数）を返す。未保存なら初期状態。",
    request: z.object({ draftId: z.string().min(1).max(100) }),
    response: z.object({
      sideIndexes: z.array(z.number()),
      basics: basicsSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.mockDecks)
        .where(eq(schema.mockDecks.draftId, args.draftId));
      const row = rows[0];
      const empty = { W: 0, U: 0, B: 0, R: 0, G: 0 };
      if (!row) return { sideIndexes: [], basics: empty };
      let sideIndexes: number[] = [];
      let basics = empty;
      try {
        const parsedSide = JSON.parse(row.sideJson) as unknown;
        if (Array.isArray(parsedSide)) {
          sideIndexes = parsedSide.filter((v): v is number => typeof v === "number");
        }
      } catch {
        sideIndexes = [];
      }
      try {
        basics = basicsSchema.parse(JSON.parse(row.basicsJson) as unknown);
      } catch {
        basics = empty;
      }
      return { sideIndexes, basics };
    },
  }),

  saveMockDeck: defineAction({
    description: "モックドラフトのデッキ構築状態（サイド割当と基本地形枚数）を保存する。",
    request: z.object({
      draftId: z.string().min(1).max(100),
      sideIndexes: z.array(z.number().int().min(0).max(200)).max(200),
      basics: basicsSchema,
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const sideJson = JSON.stringify([...new Set(args.sideIndexes)].sort((a, b) => a - b));
      const basicsJson = JSON.stringify(args.basics);
      await db
        .insert(schema.mockDecks)
        .values({ draftId: args.draftId, sideJson, basicsJson, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: schema.mockDecks.draftId,
          set: { sideJson, basicsJson, updatedAt: new Date() },
        });
      return { ok: true };
    },
  }),

  judgeDraft: defineAction({
    description:
      "判定パケットから判定文とピックレビューを自動生成する。ドラフト＋デッキごとに1回だけ生成して保存し、再入力では保存済みの判定を返す。判定は履歴へ自動保存される。",
    request: z.object({
      draftId: z.string().min(1).max(100),
      deckIndex: z.number().int().min(0).max(99),
      packet: z.string().min(1).max(20000),
      deckText: z.string().trim().min(1).max(20000),
      record: z.string().max(50).default(""),
      picklogText: z.string().max(20000).default(""),
      pickFlags: z.string().max(5000).default(""),
      deckSummary: z.string().max(5000).default(""),
      diffSummary: z.string().max(5000).default(""),
      reviewDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      force: z.boolean().default(false),
    }),
    response: judgeResponse,
    async handler(ctx, args): Promise<JudgeResult> {
      // 「40枚未満のデッキは許可しない」はサーバー側でも強制する
      // （実デッキは常に40枚以上なので実経路には影響しない）。
      const mainCount = mainCardCount(args.deckText);
      if (mainCount < 40) {
        return {
          ok: false,
          judgment: "",
          pickReview: "",
          cached: false,
          reviewId: 0,
          error: `メインデッキが40枚未満です（現在${mainCount}枚）。40枚以上に構築してから判定してください。`,
          packet: "",
        };
      }
      return judgeShared(ctx, args);
    },
  }),

  saveReview: defineAction({
    description: "デッキリスト・勝敗・ピックログを新しいレビューとして履歴に保存する。",
    request: z.object({
      deckText: z.string().trim().min(1).max(20000),
      record: z.string().max(50).default(""),
      picklogText: z.string().max(20000).default(""),
      pickFlags: z.string().max(5000).default(""),
      deckIndex: z.number().int().min(-1).max(99).default(-1),
      deckSummary: z.string().max(5000).default(""),
      diffSummary: z.string().max(5000).default(""),
      reviewDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [inserted] = await db
        .insert(schema.reviews)
        .values({
          deckText: args.deckText,
          record: args.record,
          picklogText: args.picklogText,
          pickFlags: args.pickFlags,
          deckIndex: args.deckIndex,
          deckSummary: args.deckSummary,
          diffSummary: args.diffSummary,
          judgment: "",
          reviewDate: args.reviewDate,
        })
        .returning();
      if (!inserted) throw new Error("保存に失敗しました");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  saveJudgment: defineAction({
    description: "指定レビューの判定文を保存（上書き）する。",
    request: z.object({
      id: z.number().int().positive(),
      judgment: z.string().max(50000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.reviews)
        .set({ judgment: args.judgment })
        .where(eq(schema.reviews.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  savePickReview: defineAction({
    description: "指定レビューのピックレビュー文を保存（上書き）する。",
    request: z.object({
      id: z.number().int().positive(),
      pickReview: z.string().max(50000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.reviews)
        .set({ pickReview: args.pickReview })
        .where(eq(schema.reviews.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteReview: defineAction({
    description: "指定レビューを履歴から削除する。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.reviews).where(eq(schema.reviews.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  fetchStats: defineAction({
    description:
      "17Lands統計（カード評価全体＋10アーキタイプ・アーキタイプ別勝率・環境速度）を明示操作で取得しキャッシュする（24時間クールダウン、6秒間隔、403・429で打ち切り）。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      started: z.boolean(),
      error: z.string(),
      items: z.array(
        z.object({
          key: z.string(),
          label: z.string(),
          status: z.enum(["ok", "error", "skipped"]),
          error: z.string(),
        }),
      ),
      fetchedAt: z.string(),
      nextAvailableAt: z.string(),
    }),
    async handler(ctx) {
      const result = await runFetchStats(ctx);
      ctx.invalidateQueries();
      return result;
    },
  }),

  getStatsStatus: defineAction({
    description:
      "17Lands統計キャッシュの各項目の取得日時・状態と、クールダウン残りを返す。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          key: z.string(),
          label: z.string(),
          state: z.string(),
          fetchedAt: z.string(),
          attemptedAt: z.string(),
          error: z.string(),
        }),
      ),
      fetching: z.boolean(),
      canFetch: z.boolean(),
      nextAvailableAt: z.string(),
      lastAttemptAt: z.string(),
    }),
    async handler(ctx) {
      return getStatsStatus(ctx);
    },
  }),

  getStats: defineAction({
    description:
      "17Lands統計キャッシュの内容（カード評価・アーキタイプ別勝率・環境速度）を、分析に必要な項目だけに絞って返す。未取得・保持データなしの項目はnullで、クライアントは静的事前計算へフォールバックする。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          key: z.string(),
          state: z.string(),
          fetchedAt: z.string(),
          error: z.string(),
          cards: z
            .array(
              z.object({
                name: z.string(),
                gih: z.number().nullable(),
                gihN: z.number().nullable(),
                neverGih: z.number().nullable(),
                iih: z.number().nullable(),
                oh: z.number().nullable(),
                gd: z.number().nullable(),
                alsa: z.number().nullable(),
                ata: z.number().nullable(),
              }),
            )
            .nullable(),
          colorRows: z
            .array(
              z.object({
                shortName: z.string(),
                isSummary: z.boolean(),
                wins: z.number(),
                games: z.number(),
              }),
            )
            .nullable(),
          speedRows: z
            .array(
              z.object({
                expansion: z.string(),
                avgTurns: z.number(),
                sampleSize: z.number(),
                turns: z.record(z.string(), z.number()),
              }),
            )
            .nullable(),
        }),
      ),
    }),
    async handler(ctx) {
      return getStatsData(ctx);
    },
  }),
} satisfies ActionsModule;
