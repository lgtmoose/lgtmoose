ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_kind" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_origin" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_label" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_actor" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_head" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "pending_failed_head" text;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "carried_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "carried_kind" text;