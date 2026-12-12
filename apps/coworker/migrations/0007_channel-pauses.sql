CREATE TABLE "coworker_channel_states" (
	"channel_id" text PRIMARY KEY NOT NULL,
	"was_private" boolean NOT NULL,
	"paused_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
