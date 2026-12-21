CREATE TABLE judgments (
  draft_id TEXT NOT NULL,
  deck_index INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'done',
  generation INTEGER NOT NULL DEFAULT 0,
  packet_hash TEXT NOT NULL DEFAULT '',
  judgment TEXT NOT NULL DEFAULT '',
  pick_review TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (draft_id, deck_index)
);
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN draft_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE UNIQUE INDEX reviews_draft_deck_unique ON reviews (draft_id, deck_index) WHERE draft_id <> '';
