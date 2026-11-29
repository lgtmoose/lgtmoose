ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review_origin" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review_label" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review_actor" text;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "carried_review_execution" text;