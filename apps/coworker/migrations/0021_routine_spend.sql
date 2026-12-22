ALTER TABLE "coworker_spend" ADD COLUMN "routine_id" bigint;--> statement-breakpoint
ALTER TABLE "coworker_routines" ADD COLUMN "capped_period" text;