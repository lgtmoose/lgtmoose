CREATE TABLE "coworker_spend" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"period" text NOT NULL,
	"workspace_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"reserved_usd" double precision NOT NULL,
	"cost_usd" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "coworker_spend_alerts" (
	"period" text NOT NULL,
	"percent" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coworker_spend_alerts_period_percent_pk" PRIMARY KEY("period","percent")
);
