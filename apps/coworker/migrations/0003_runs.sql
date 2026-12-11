CREATE TABLE "coworker_runs" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"platform" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"allowed_tools" text[] NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coworker_tool_audit" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"run_id" text NOT NULL,
	"person_id" text,
	"tool" text NOT NULL,
	"arg_names" text[] NOT NULL,
	"outcome" text NOT NULL,
	"result_bytes" integer
);
