ALTER TABLE "coworker_pending_actions" ADD COLUMN "claimed_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "coworker_pending_actions" ADD COLUMN "finished_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "coworker_pending_actions" ADD COLUMN "failure" text;--> statement-breakpoint
CREATE INDEX "coworker_pending_actions_approved" ON "coworker_pending_actions" USING btree ("decided_at") WHERE "coworker_pending_actions"."state" = 'approved';