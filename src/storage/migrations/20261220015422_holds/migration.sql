CREATE TABLE `holds` (
	`session_id` text PRIMARY KEY,
	`holder` text NOT NULL,
	`pid` integer NOT NULL,
	`held_at` text NOT NULL
);
