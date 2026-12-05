-- The access gate: who a run turned away for its author's credentials came from (its job's actor),
-- so a requested review the reconciler queues again once they store one is still theirs. Nullable:
-- nothing to backfill.
ALTER TABLE "review_runs" ADD COLUMN "turned_away_actor" text;
