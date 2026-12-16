-- A sign-in stored before this names no Slack account, and none of them opens since sign-ins are
-- bound to their server URL (NIC-1871): delete them, so every row names the account that connected it.
DELETE FROM "coworker_source_grants";--> statement-breakpoint
ALTER TABLE "coworker_source_grants" ADD COLUMN "slack_user_id" text NOT NULL;--> statement-breakpoint
CREATE INDEX "coworker_source_grants_slack_user_id_index" ON "coworker_source_grants" USING btree ("slack_user_id");