CREATE TABLE "coworker_followup_offers" (
	"channel_id" text NOT NULL,
	"message_id" text NOT NULL,
	"offered_at" timestamp with time zone NOT NULL,
	CONSTRAINT "coworker_followup_offers_channel_id_message_id_pk" PRIMARY KEY("channel_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "coworker_followups" (
	"channel_id" text PRIMARY KEY NOT NULL,
	"announced_at" timestamp with time zone,
	"checked_at" timestamp with time zone
);
