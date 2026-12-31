CREATE TABLE IF NOT EXISTS `stack_notification` (
	`stack_name` text PRIMARY KEY NOT NULL,
	`muted` integer DEFAULT false NOT NULL
);
