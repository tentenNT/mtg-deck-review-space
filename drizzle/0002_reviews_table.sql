DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deck_text TEXT NOT NULL,
  record TEXT NOT NULL DEFAULT '',
  picklog_text TEXT NOT NULL DEFAULT '',
  judgment TEXT NOT NULL DEFAULT '',
  review_date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
