CREATE TYPE "public"."verify_run_status" AS ENUM('queued', 'running', 'passed', 'failed', 'blocked');--> statement-breakpoint
CREATE TABLE "verify_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"base_ref" text NOT NULL,
	"config_sha" text NOT NULL,
	"requested_by" text NOT NULL,
	"request_key" text NOT NULL,
	"environment" text NOT NULL,
	"setup" jsonb NOT NULL,
	"blocking" boolean NOT NULL,
	"status" "verify_run_status" NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "verify_runs_request_idx" ON "verify_runs" USING btree ("repo","pr_number","request_key");--> statement-breakpoint
CREATE INDEX "verify_runs_pull_idx" ON "verify_runs" USING btree ("repo","pr_number","created_at");