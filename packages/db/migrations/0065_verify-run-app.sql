DROP INDEX "verify_runs_request_idx";--> statement-breakpoint
ALTER TABLE "verify_runs" ADD COLUMN "app" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "verify_runs_request_idx" ON "verify_runs" USING btree ("tenant_id","repo","pr_number","request_key","app");