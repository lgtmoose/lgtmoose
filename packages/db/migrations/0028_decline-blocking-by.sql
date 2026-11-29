CREATE TABLE "repo_settings" (
	"repo" text PRIMARY KEY NOT NULL,
	"decline_blocking_by" text[] DEFAULT '{}'::text[] NOT NULL,
	"read_at_sha" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "base_is_default" boolean;--> statement-breakpoint
-- `decline.blocking_by` (NIC-1203): the PR's author may decline a blocking finding when the
-- repository lists them, in the list read at its default branch's tip (`repo_settings`), and the
-- PR is known to be based on the default branch (null, not known yet, grants nothing). A
-- protected category or a `prompt_injection` finding still needs someone else, whatever the list
-- says. Same signature as in 0026, so the dashboard login's EXECUTE grant still applies.
CREATE OR REPLACE FUNCTION "lgtmoose_decline_finding"("p_finding" uuid, "p_login" text, "p_reason" text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  "v_sha" text;
  "v_held" boolean;
BEGIN
  IF "p_login" IS NULL OR length(btrim("p_login")) = 0 OR length("p_login") > 100 THEN
    RAISE EXCEPTION 'a decline needs a login';
  END IF;
  IF "p_reason" IS NULL OR length(btrim("p_reason")) = 0 OR length("p_reason") > 2000 THEN
    RAISE EXCEPTION 'a decline needs a reason of at most 2000 characters';
  END IF;
  -- The thread rule: the PR's author can't decline a protected finding, or a blocking one unless
  -- the default branch lists them in decline.blocking_by, the PR is based on it, and it isn't a
  -- prompt_injection finding.
  SELECT lower("p"."author") = lower("p_login")
         AND ("f"."rule_category" IN ('authz', 'tenant_scoping', 'money', 'secrets')
              OR ("f"."severity" = 'blocking'
                  AND NOT (coalesce("p"."base_is_default", false)
                           AND "f"."rule_category" <> 'prompt_injection'
                           AND lower("p_login") = ANY (coalesce("s"."decline_blocking_by", '{}'::text[])))))
    INTO "v_held"
    FROM "findings" "f"
    JOIN "pull_requests" "p" ON "p"."id" = "f"."pull_request_id"
    LEFT JOIN "repo_settings" "s" ON "s"."repo" = lower("p"."repo")
   WHERE "f"."id" = "p_finding";
  IF "v_held" THEN
    RAISE EXCEPTION 'the pull request''s author can''t decline a blocking or protected finding';
  END IF;
  UPDATE "findings" SET "status" = 'declined', "updated_at" = now()
   WHERE "id" = "p_finding" AND "source" = 'self' AND "status" IN ('open', 'outdated')
   RETURNING "raised_at_sha" INTO "v_sha";
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO "finding_events" ("finding_id", "type", "actor", "actor_login", "sha", "reason", "learn_pending")
    VALUES ("p_finding", 'declined', 'human', "p_login", "v_sha", btrim("p_reason"), true);
  RETURN true;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "lgtmoose_decline_finding"(uuid, text, text) FROM PUBLIC;
