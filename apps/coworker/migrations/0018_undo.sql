DROP INDEX "coworker_pending_actions_call";--> statement-breakpoint
ALTER TABLE "coworker_pending_actions" ADD COLUMN "undo_of" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "coworker_pending_actions_undo_of" ON "coworker_pending_actions" USING btree ("undo_of") WHERE "coworker_pending_actions"."undo_of" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "coworker_pending_actions_call" ON "coworker_pending_actions" USING btree ("run_id","tool",md5("args_key")) WHERE "coworker_pending_actions"."undo_of" is null;