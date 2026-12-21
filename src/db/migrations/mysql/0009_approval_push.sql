CREATE TABLE `approval_push` (
	`id` varchar(64) NOT NULL,
	`session_id` varchar(100) NOT NULL,
	`subscription` json NOT NULL,
	`delivered` json NOT NULL,
	`revision` int NOT NULL DEFAULT 0,
	`retry_at` datetime(3),
	CONSTRAINT `approval_push_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `approval_push` ADD CONSTRAINT `approval_push_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE cascade ON UPDATE no action;