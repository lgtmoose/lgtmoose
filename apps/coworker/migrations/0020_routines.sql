CREATE TABLE "coworker_routines" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "coworker_routines_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"platform" text NOT NULL,
	"workspace_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"created_by" text NOT NULL,
	"schedule" text NOT NULL,
	"time_zone" text NOT NULL,
	"prompt" text NOT NULL,
	"next_run_at" timestamp with time zone NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "coworker_routines_next_run_at_index" ON "coworker_routines" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "coworker_routines_workspace_id_index" ON "coworker_routines" USING btree ("workspace_id");