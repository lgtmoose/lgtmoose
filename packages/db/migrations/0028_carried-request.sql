ALTER TABLE "dispatched_executions" ADD COLUMN "request" jsonb;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "checks_wait_request" jsonb;