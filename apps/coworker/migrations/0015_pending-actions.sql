CREATE TABLE "coworker_pending_actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"person_id" text NOT NULL,
	"platform" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"tool" text NOT NULL,
	"args" jsonb NOT NULL,
	"args_key" text NOT NULL,
	"summary" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"approvers" text[] NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"decided_by" text,
	"decided_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "coworker_pending_actions_call" ON "coworker_pending_actions" USING btree ("run_id","tool",md5("args_key"));--> statement-breakpoint
CREATE INDEX "coworker_pending_actions_expires_at" ON "coworker_pending_actions" USING btree ("expires_at");