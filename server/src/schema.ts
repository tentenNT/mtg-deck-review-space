import { sql } from "drizzle-orm";
import { integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const reviews = sqliteTable(
  "reviews",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deckText: text("deck_text").notNull(),
    record: text("record").notNull().default(""),
    picklogText: text("picklog_text").notNull().default(""),
    // 保存時点のピック旗立て結果（1行1件）。ピックログから再計算もできるが、
    // データ更新後も当時の旗を残すためレコードに保存する。
    pickFlags: text("pick_flags").notNull().default(""),
    // てんこが書いたピックレビュー文（貼り付け保存）。
    pickReview: text("pick_review").notNull().default(""),
    judgment: text("judgment").notNull().default(""),
    // 主対象デッキの deck_index（URL取得時のみ。貼り付け経路は -1）。
    deckIndex: integer("deck_index").notNull().default(-1),
    // 取得元ドラフトの draft_id（URL取得時のみ。自動保存の重複防止に使う）。
    draftId: text("draft_id").notNull().default(""),
    // デッキ使用サマリー（1行1件）。単一デッキ・貼り付け経路では空。
    deckSummary: text("deck_summary").notNull().default(""),
    // 差分サマリー＋大幅組み直しフラグ（1行1件）。
    diffSummary: text("diff_summary").notNull().default(""),
    // 日付（YYYY-MM-DD）。初期サンプルは実施日、それ以外は保存日。
    reviewDate: text("review_date").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    // 自動保存の履歴はドラフト＋デッキごとに1件だけ（DB側でも保証する）。
    // 旧履歴・手動保存は draft_id = '' のため対象外。
    uniqueIndex("reviews_draft_deck_unique")
      .on(t.draftId, t.deckIndex)
      .where(sql`${t.draftId} <> ''`),
  ],
);

// 自動判定の保存先。ドラフト＋デッキごとに1件だけ保持し、同じURLを
// 貼り直しても再生成しない（再判定は明示操作のときだけ）。
export const judgments = sqliteTable(
  "judgments",
  {
    draftId: text("draft_id").notNull(),
    deckIndex: integer("deck_index").notNull(),
    // 生成の排他状態。'generating' は生成中（created_at が取得時刻）、'done' は生成済み。
    // 複数ワーカー間でも推論を1回に保つためのDB側の主張に使う。
    state: text("state").notNull().default("done"),
    // 生成の通し番号。生成が完了するたびに増える。判定文の内容ではなく
    // この値で「呼び出し開始後に別ワーカーが生成を完了したか」を識別する
    // （再生成結果が前回と同文でも完了を認識できるため）。
    generation: integer("generation").notNull().default(0),
    // 判定時点のパケットのハッシュ（材料の同一性判定に使う）。
    packetHash: text("packet_hash").notNull().default(""),
    // 判定生成に使ったパケット本文。統計更新でパケットが変わっても、
    // 保存済み判定の根拠（出典・統計取得日・数値）を当時のまま追える。
    // パケット保存導入前の判定は null（旧形式）。
    packet: text("packet"),
    judgment: text("judgment").notNull().default(""),
    pickReview: text("pick_review").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.draftId, t.deckIndex] })],
);

// 初期サンプルを一度だけ入れるための印。削除しても復活しない。
export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// モックドラフトのデッキ構築状態。ドラフトごとに1件だけ保持し、
// 再訪時にメイン／サイドの割当と基本地形枚数を復元する。
export const mockDecks = sqliteTable("mock_decks", {
  draftId: text("draft_id").primaryKey(),
  // サイドボード側にあるプール内インデックスのJSON配列。
  sideJson: text("side_json").notNull().default("[]"),
  // 基本地形の枚数 {"W":0,"U":0,"B":0,"R":0,"G":0}。
  basicsJson: text("basics_json").notNull().default("{}"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 17Landsからサーバー側取得したドラフト一式のキャッシュ。
// 同じdraft_idは再取得しない（ドラフトごとに取得は1セット）。
// bundle_json はアカウント系ID・試合内詳細を除いた整形済みデータのみ。
export const draftCache = sqliteTable("draft_cache", {
  draftId: text("draft_id").primaryKey(),
  picklogText: text("picklog_text").notNull(),
  pickCount: integer("pick_count").notNull(),
  bundleJson: text("bundle_json").notNull().default(""),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 17Lands統計（カード評価・アーキタイプ別勝率・環境速度）のキャッシュ。
// 1行=1取得単位（key 例: card_all / card_RG / color_ratings / play_draw）。
// 取得は明示操作時のみで、判定時はこのテーブルを読むだけにする。
// payload_json は検証済みJSON本文。取得失敗時は前回分を保持し、
// state/error/attempted_at だけを更新する。
// key='__claim__' の行は取得全体の単一実行の主張とクールダウン判定に使う
// （attempted_at が直近の取得開始時刻、state が fetching/idle/error）。
export const statsCache = sqliteTable("stats_cache", {
  key: text("key").primaryKey(),
  payloadJson: text("payload_json").notNull().default(""),
  // 最後に取得に成功した時刻。未取得なら null。
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }),
  // 最後に取得を試みた時刻（成功・失敗を問わない）。
  attemptedAt: integer("attempted_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // 'ok' | 'error' | 'fetching' | 'idle'（claim行のみ fetching/idle）
  state: text("state").notNull().default("idle"),
  error: text("error").notNull().default(""),
});
