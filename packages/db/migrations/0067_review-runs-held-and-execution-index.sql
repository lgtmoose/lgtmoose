ALTER TABLE "review_runs" ADD COLUMN "review_held" text;--> statement-breakpoint
CREATE INDEX "review_runs_execution_idx" ON "review_runs" USING btree ("tenant_id","execution_arn");