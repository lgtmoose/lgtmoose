ALTER TABLE "coworker_runs" ADD COLUMN "channel_id" text;--> statement-breakpoint
ALTER TABLE "coworker_runs" ADD COLUMN "thread_id" text;--> statement-breakpoint
ALTER TABLE "coworker_pending_actions" ADD COLUMN "channel_id" text;--> statement-breakpoint
ALTER TABLE "coworker_pending_actions" ADD COLUMN "thread_id" text;