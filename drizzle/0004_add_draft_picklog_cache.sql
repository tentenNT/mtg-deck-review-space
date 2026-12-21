CREATE TABLE draft_cache (
  draft_id TEXT PRIMARY KEY,
  picklog_text TEXT NOT NULL,
  pick_count INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
);
