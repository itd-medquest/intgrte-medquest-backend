CREATE TABLE `pv_assignments` (
	`user_id` varchar(100) NOT NULL,
	`menus` json NOT NULL,
	`scopes` json NOT NULL,
	`version` int NOT NULL DEFAULT 1,
	CONSTRAINT `pv_assignments_user_id` PRIMARY KEY(`user_id`)
);
--> statement-breakpoint
CREATE TABLE `pv_commands` (
	`id` varchar(100) NOT NULL,
	`actor_id` varchar(100) NOT NULL,
	`fingerprint` varchar(64) NOT NULL,
	`result` json NOT NULL,
	CONSTRAINT `pv_commands_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `pv_counters` (
	`company_id` varchar(100) NOT NULL,
	`kind` varchar(12) NOT NULL,
	`next` int NOT NULL DEFAULT 1,
	CONSTRAINT `pv_counter_company_kind` UNIQUE(`company_id`,`kind`)
);
--> statement-breakpoint
CREATE TABLE `pv_documents` (
	`id` varchar(100) NOT NULL,
	`kind` varchar(12) NOT NULL,
	`company_id` varchar(100) NOT NULL,
	`version` int NOT NULL,
	`payload` json NOT NULL,
	`created_by` varchar(100) NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `pv_documents_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `pv_files` (
	`id` varchar(100) NOT NULL,
	`company_id` varchar(100) NOT NULL,
	`owner_id` varchar(100) NOT NULL,
	`document_id` varchar(100),
	`purpose` varchar(12) NOT NULL,
	`name` varchar(255) NOT NULL,
	`mime` varchar(100) NOT NULL,
	`size` int NOT NULL,
	`digest` varchar(64) NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `pv_files_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `pv_proofs` (
	`token` varchar(100) NOT NULL,
	`document_id` varchar(100) NOT NULL,
	`version` int NOT NULL,
	`role` varchar(20) NOT NULL,
	`person_id` varchar(100) NOT NULL,
	`name` varchar(255) NOT NULL,
	`document_number` varchar(255) NOT NULL,
	`approved_at` varchar(40) NOT NULL,
	`digest` varchar(64) NOT NULL,
	CONSTRAINT `pv_proofs_token` PRIMARY KEY(`token`)
);
--> statement-breakpoint
ALTER TABLE `pv_counters` ADD CONSTRAINT `pv_counters_company_id_branches_id_fk` FOREIGN KEY (`company_id`) REFERENCES `branches`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `pv_documents` ADD CONSTRAINT `pv_documents_company_id_branches_id_fk` FOREIGN KEY (`company_id`) REFERENCES `branches`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `pv_files` ADD CONSTRAINT `pv_files_company_id_branches_id_fk` FOREIGN KEY (`company_id`) REFERENCES `branches`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `pv_files` ADD CONSTRAINT `pv_files_document_id_pv_documents_id_fk` FOREIGN KEY (`document_id`) REFERENCES `pv_documents`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `pv_proofs` ADD CONSTRAINT `pv_proofs_document_id_pv_documents_id_fk` FOREIGN KEY (`document_id`) REFERENCES `pv_documents`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `pv_documents_company` ON `pv_documents` (`company_id`);