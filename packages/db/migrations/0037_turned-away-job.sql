-- The access gate: what a run turned away for its author's credentials was (its job's kind and
-- request), so the review queued once they store one is the same, and when that was queued (once
-- per turned-away run). All nullable: nothing to backfill.
ALTER TABLE "review_runs" ADD COLUMN "turned_away_kind" text;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "turned_away_requested" text;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "credentials_requeued_at" timestamp with time zone;
