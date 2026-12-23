CREATE TABLE `stats_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`payload_json` text DEFAULT '' NOT NULL,
	`fetched_at` integer,
	`attempted_at` integer NOT NULL,
	`state` text DEFAULT 'idle' NOT NULL,
	`error` text DEFAULT '' NOT NULL
);
