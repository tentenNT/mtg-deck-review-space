CREATE TABLE `mock_decks` (
	`draft_id` text PRIMARY KEY NOT NULL,
	`side_json` text DEFAULT '[]' NOT NULL,
	`basics_json` text DEFAULT '{}' NOT NULL,
	`updated_at` integer NOT NULL
);
