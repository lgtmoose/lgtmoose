ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review_actor" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review_run_id" text;