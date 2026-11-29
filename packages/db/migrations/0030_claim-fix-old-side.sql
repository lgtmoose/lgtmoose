-- NIC-1201: a fix claim may also be made on a finding on the old side of the diff (a line the PR
-- removed or changed): the recheck checks the code at head, and closes it only when its verdict
-- names, by full path, a changed file that holds the fix. Still only our own open or outdated
-- findings on a line of a file. A new claim is checked again even at a head a recheck already
-- checked the last one at: it clears "fix_claim_checked_sha". CREATE OR REPLACE keeps the
-- function's owner and grants.
CREATE OR REPLACE FUNCTION "lgtmoose_claim_fix"("p_finding" uuid, "p_login" text)
RETURNS timestamp with time zone
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  "v_at" timestamp with time zone := date_trunc('milliseconds', now());
  "v_sha" text;
BEGIN
  IF "p_login" IS NULL OR length(btrim("p_login")) = 0 OR length("p_login") > 100 THEN
    RAISE EXCEPTION 'a fix claim needs a login';
  END IF;
  -- Only a finding the recheck can take: on a line of a file, either side.
  UPDATE "findings" SET "fix_claimed_at" = "v_at", "fix_claimed_by" = "p_login",
         "fix_claim_checked_sha" = NULL, "updated_at" = now()
   WHERE "id" = "p_finding" AND "source" = 'self' AND "status" IN ('open', 'outdated')
     AND "side" IN ('RIGHT', 'LEFT') AND "path" IS NOT NULL AND "line" IS NOT NULL
   RETURNING "raised_at_sha" INTO "v_sha";
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO "finding_events" ("finding_id", "type", "actor", "actor_login", "sha")
    VALUES ("p_finding", 'fix_claimed', 'human', "p_login", "v_sha");
  RETURN "v_at";
END $$;
