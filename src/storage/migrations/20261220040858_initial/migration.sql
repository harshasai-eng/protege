CREATE TABLE `domains` (
	`domain_id` integer PRIMARY KEY,
	`name` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `holds` (
	`session_id` text PRIMARY KEY,
	`holder` text NOT NULL,
	`pid` integer NOT NULL,
	`held_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `items` (
	`item_id` integer PRIMARY KEY,
	`session_id` text NOT NULL,
	`run_index` integer NOT NULL,
	`turn_index` integer NOT NULL,
	`kind` text NOT NULL,
	`call_item_id` integer,
	`content` text,
	`metadata` text,
	`provider_item` text,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_items_session_id_run_index_runs_session_id_run_index_fk` FOREIGN KEY (`session_id`,`run_index`) REFERENCES `runs`(`session_id`,`run_index`)
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`session_id` text NOT NULL,
	`run_index` integer NOT NULL,
	`started_at` text NOT NULL,
	`ended_at` text,
	`end_reason` text,
	CONSTRAINT `runs_pk` PRIMARY KEY(`session_id`, `run_index`),
	CONSTRAINT `fk_runs_session_id_sessions_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`session_id`)
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`session_id` text PRIMARY KEY,
	`domain_id` integer NOT NULL,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`parent_session_id` text,
	`parent_call_item_id` integer,
	`created_at` text NOT NULL,
	`last_active_at` text NOT NULL,
	`title` text NOT NULL,
	`mode` text NOT NULL,
	`tasks` text NOT NULL,
	`prompt` text NOT NULL,
	`finished_at` text,
	`outcome` text,
	CONSTRAINT `fk_sessions_domain_id_domains_domain_id_fk` FOREIGN KEY (`domain_id`) REFERENCES `domains`(`domain_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `domains_name_nocase` ON `domains` ("name" COLLATE NOCASE);--> statement-breakpoint
CREATE INDEX `items_session` ON `items` (`session_id`,`item_id`);