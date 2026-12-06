CREATE TABLE "learning_sync_checks" (
	"repo" text PRIMARY KEY NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"sync_enabled" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "learning_syncs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"commit_sha" text NOT NULL,
	"content_sha256" text NOT NULL,
	"learning_ids" jsonb NOT NULL,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "learning_syncs_repo_idx" ON "learning_syncs" USING btree ("repo","created_at");