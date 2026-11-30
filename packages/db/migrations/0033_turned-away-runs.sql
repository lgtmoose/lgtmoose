ALTER TYPE "public"."run_status" ADD VALUE 'turned_away';--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "turned_away" text;
-- NIC-1221. The migrator applies pending migrations in one transaction, and a value added with
-- ALTER TYPE ... ADD VALUE can't be used before that commits, so nothing here uses it. Existing
-- rows are left as they are: runs turned away before this stay `superseded`.
