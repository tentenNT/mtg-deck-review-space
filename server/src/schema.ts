import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const reviews = sqliteTable("reviews", {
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
  // デッキ使用サマリー（1行1件）。単一デッキ・貼り付け経路では空。
  deckSummary: text("deck_summary").notNull().default(""),
  // 差分サマリー＋大幅組み直しフラグ（1行1件）。
  diffSummary: text("diff_summary").notNull().default(""),
  // 日付（YYYY-MM-DD）。初期サンプルは実施日、それ以外は保存日。
  reviewDate: text("review_date").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 初期サンプルを一度だけ入れるための印。削除しても復活しない。
export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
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
