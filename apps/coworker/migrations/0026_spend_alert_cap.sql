ALTER TABLE "coworker_spend_alerts" ADD COLUMN "cap_usd" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "coworker_spend_alerts" DROP CONSTRAINT "coworker_spend_alerts_period_percent_pk";--> statement-breakpoint
ALTER TABLE "coworker_spend_alerts" ADD CONSTRAINT "coworker_spend_alerts_period_percent_cap_usd_pk" PRIMARY KEY("period","percent","cap_usd");
