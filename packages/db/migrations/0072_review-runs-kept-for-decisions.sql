ALTER TABLE "review_runs" ADD COLUMN "merge_base" text;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "ticket_gaps" integer;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "tickets_injected" boolean;