CREATE TABLE "coworker_turn_job_keys" (
	"key" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coworker_turn_jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"message_id" text NOT NULL,
	"thread_key" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"job" jsonb NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"drop_reason" text,
	"interrupt_reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "coworker_turn_jobs_open" ON "coworker_turn_jobs" USING btree ("state") WHERE "coworker_turn_jobs"."state" in ('queued', 'running', 'interrupted');