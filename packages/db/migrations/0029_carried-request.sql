ALTER TABLE "dispatched_executions" ADD COLUMN "request" jsonb;--> statement-breakpoint
ALTER TABLE "dispatched_executions" ADD COLUMN "merged_request" jsonb;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "last_event_head" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "command_deliveries" text[];--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "checks_wait_request" jsonb;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "reviews_code" boolean;