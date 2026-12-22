ALTER TABLE "coworker_routines" ADD COLUMN "webhook_secret" "bytea";--> statement-breakpoint
ALTER TABLE "coworker_routines" ADD COLUMN "webhook_signed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coworker_routines" ADD COLUMN "webhook_started_at" timestamp with time zone;