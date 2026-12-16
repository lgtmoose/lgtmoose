CREATE TABLE "coworker_source_clients" (
	"source" text PRIMARY KEY NOT NULL,
	"server_url" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
