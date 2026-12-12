ALTER TABLE "coworker_channel_states" ADD COLUMN "enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coworker_channel_states" ADD COLUMN "enabled_by" text;