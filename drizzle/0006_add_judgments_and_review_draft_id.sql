CREATE TABLE judgments (
  draft_id TEXT NOT NULL,
  deck_index INTEGER NOT NULL,
  packet_hash TEXT NOT NULL DEFAULT '',
  judgment TEXT NOT NULL DEFAULT '',
  pick_review TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (draft_id, deck_index)
);
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN draft_id TEXT NOT NULL DEFAULT '';
