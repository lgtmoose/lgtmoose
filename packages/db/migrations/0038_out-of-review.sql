-- The access gate: whether the reconciler last saw an open PR as one LGTMoose doesn't review (a
-- draft, or labelled skip-lgtmoose), which the Waiting on credentials list leaves out, as the
-- reconciler does. False until a sweep sees it so.
ALTER TABLE "pull_requests" ADD COLUMN "out_of_review" boolean DEFAULT false NOT NULL;
