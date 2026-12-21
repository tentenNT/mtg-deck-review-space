ALTER TABLE reviews ADD COLUMN deck_index INTEGER NOT NULL DEFAULT -1;
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN deck_summary TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN diff_summary TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE draft_cache ADD COLUMN bundle_json TEXT NOT NULL DEFAULT '';
