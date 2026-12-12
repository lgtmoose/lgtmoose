ALTER TABLE "spend_ledger" ADD COLUMN "review_cost_usd" numeric(12, 4);--> statement-breakpoint
ALTER TABLE "spend_ledger" ADD COLUMN "review_batches" integer;