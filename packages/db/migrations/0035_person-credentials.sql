-- NIC-1230: PR authors' own Claude tokens. Which person's token a batch attempt ran on, and the
-- PR author's numeric GitHub user ID. Both nullable: nothing to backfill.
ALTER TABLE "provider_usage" ADD COLUMN "person_id" bigint;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "author_id" bigint;--> statement-breakpoint
CREATE INDEX "provider_usage_person_idx" ON "provider_usage" USING btree ("person_id","created_at");