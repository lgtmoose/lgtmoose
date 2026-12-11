CREATE INDEX "coworker_runs_expires_at" ON "coworker_runs" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "coworker_tool_audit_at" ON "coworker_tool_audit" USING btree ("at");