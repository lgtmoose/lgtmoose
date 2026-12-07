CREATE TABLE "named_check_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"base" text NOT NULL,
	"run_id" uuid,
	"name" text NOT NULL,
	"instruction" text NOT NULL,
	"mode" text NOT NULL,
	"result" text NOT NULL,
	"overridden" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "named_check_overrides" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"name" text NOT NULL,
	"instruction" text NOT NULL,
	"mode" text NOT NULL,
	"login" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "named_check_decisions" ADD CONSTRAINT "named_check_decisions_run_id_review_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."review_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "named_check_decisions_pr_name_key" ON "named_check_decisions" USING btree ("repo","pr_number","name");--> statement-breakpoint
CREATE UNIQUE INDEX "named_check_overrides_pr_name_key" ON "named_check_overrides" USING btree ("repo","pr_number","name");