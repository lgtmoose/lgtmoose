-- Who took a pending reply or explain (NIC-1210): the run answering it. Another run takes it
-- only once that run has ended, so two runs can't both answer it. Nullable: nothing to backfill,
-- and a run that's deleted frees what it took.
ALTER TABLE "pending_replies" ADD COLUMN "claimed_by" uuid;--> statement-breakpoint
ALTER TABLE "pending_replies" ADD CONSTRAINT "pending_replies_claimed_by_review_runs_id_fk" FOREIGN KEY ("claimed_by") REFERENCES "public"."review_runs"("id") ON DELETE set null ON UPDATE no action;