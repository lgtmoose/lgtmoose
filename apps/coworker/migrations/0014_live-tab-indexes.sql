CREATE INDEX "coworker_turn_jobs_enqueued_at" ON "coworker_turn_jobs" USING btree ("enqueued_at");--> statement-breakpoint
CREATE INDEX "coworker_spend_created_at" ON "coworker_spend" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "coworker_runs_created_at" ON "coworker_runs" USING btree ("created_at");