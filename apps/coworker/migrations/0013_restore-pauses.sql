CREATE TABLE "coworker_restore_pauses" (
	"snapshot" text PRIMARY KEY NOT NULL,
	"paused_at" timestamp with time zone DEFAULT now() NOT NULL
);
