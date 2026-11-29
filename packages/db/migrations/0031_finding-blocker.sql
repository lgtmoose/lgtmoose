-- NIC-1202: why an open finding can't close yet, as the run that last considered it recorded,
-- at that run's head and when. Null until a run has; nothing to backfill.
ALTER TABLE "findings" ADD COLUMN "blocker" text;--> statement-breakpoint
ALTER TABLE "findings" ADD COLUMN "blocker_detail" text;--> statement-breakpoint
ALTER TABLE "findings" ADD COLUMN "blocker_sha" text;--> statement-breakpoint
ALTER TABLE "findings" ADD COLUMN "blocker_at" timestamp with time zone;