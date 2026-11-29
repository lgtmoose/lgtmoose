-- `decline.blocking_by` (NIC-1203): the API decides live, from GitHub, whether the PR's author
-- is listed at the default branch's tip and the PR is based on it, and says so with
-- `p_author_allowed`. Nothing about it is stored. Whatever the flag says, the author can't
-- decline a protected or `prompt_injection` finding; the flag only lets them decline another
-- blocking one. The three-argument function stays for one release, as a wrapper that passes
-- false, so a dashboard still on the old code keeps working (and keeps its EXECUTE grant)
-- during a rolling deploy.
CREATE FUNCTION "lgtmoose_decline_finding"("p_finding" uuid, "p_login" text, "p_reason" text, "p_author_allowed" boolean)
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
  -- The thread rule: the PR's author can't decline a protected or prompt_injection finding, nor
  -- another blocking one unless the caller checked decline.blocking_by and allows it.
  SELECT lower("p"."author") = lower("p_login")
         AND ("f"."rule_category" IN ('authz', 'tenant_scoping', 'money', 'secrets', 'prompt_injection')
              OR ("f"."severity" = 'blocking' AND NOT coalesce("p_author_allowed", false)))
    INTO "v_held"
    FROM "findings" "f" JOIN "pull_requests" "p" ON "p"."id" = "f"."pull_request_id"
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
REVOKE ALL ON FUNCTION "lgtmoose_decline_finding"(uuid, text, text, boolean) FROM PUBLIC;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "lgtmoose_decline_finding"("p_finding" uuid, "p_login" text, "p_reason" text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT "lgtmoose_decline_finding"("p_finding", "p_login", "p_reason", false);
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "lgtmoose_decline_finding"(uuid, text, text) FROM PUBLIC;
