-- Enable and force tenant RLS across all 27 tenant-owned tables, and scope
-- SECURITY DEFINER finding-answer functions to the active tenant (NIC-1560).
CREATE FUNCTION "lgtmoose_current_tenant_id"() RETURNS uuid
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid;
$$;--> statement-breakpoint
ALTER TABLE "artifacts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "artifacts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "artifacts"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "dashboard_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dashboard_sessions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "dashboard_sessions"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "dispatched_executions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dispatched_executions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "dispatched_executions"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "feedback" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "feedback" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "feedback"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "files_reviewed" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "files_reviewed" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "files_reviewed"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "finding_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finding_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "finding_events"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "findings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "findings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "findings"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "job_queue" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_queue" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "job_queue"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "learning_bootstrap_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "learning_bootstrap_items" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "learning_bootstrap_items"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "learning_bootstraps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "learning_bootstraps" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "learning_bootstraps"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "learning_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "learning_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "learning_events"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "learning_sync_checks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "learning_sync_checks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "learning_sync_checks"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "learning_syncs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "learning_syncs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "learning_syncs"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "learnings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "learnings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "learnings"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "local_executions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "local_executions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "local_executions"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "named_check_decisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "named_check_decisions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "named_check_decisions"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "named_check_overrides" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "named_check_overrides" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "named_check_overrides"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "pending_replies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pending_replies" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pending_replies"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "provider_cooldowns" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "provider_cooldowns" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "provider_cooldowns"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "provider_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "provider_usage" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "provider_usage"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pull_request_dispatches"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "pull_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pull_requests" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pull_requests"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "review_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "review_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "review_runs"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "setting_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "setting_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "setting_events"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "settings"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "spend_ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "spend_ledger" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "spend_ledger"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "verify_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "verify_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "verify_runs"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
CREATE OR REPLACE FUNCTION "lgtmoose_claim_fix"("p_finding" uuid, "p_login" text)
RETURNS timestamp with time zone
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  "v_at" timestamp with time zone := date_trunc('milliseconds', now());
  "v_tenant" uuid := "lgtmoose_current_tenant_id"();
  "v_sha" text;
  "v_tenant_id" uuid;
BEGIN
  IF "p_login" IS NULL OR length(btrim("p_login")) = 0 OR length("p_login") > 100 THEN
    RAISE EXCEPTION 'a fix claim needs a login';
  END IF;
  IF "v_tenant" IS NULL THEN
    RETURN NULL;
  END IF;
  -- Only a finding the recheck can take: on a line of a file, either side, in the active tenant.
  UPDATE "findings" SET "fix_claimed_at" = "v_at", "fix_claimed_by" = "p_login",
         "fix_claim_checked_sha" = NULL, "updated_at" = now()
   WHERE "id" = "p_finding" AND "tenant_id" = "v_tenant" AND "source" = 'self' AND "status" IN ('open', 'outdated')
     AND "side" IN ('RIGHT', 'LEFT') AND "path" IS NOT NULL AND "line" IS NOT NULL
   RETURNING "raised_at_sha", "tenant_id" INTO "v_sha", "v_tenant_id";
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO "finding_events" ("tenant_id", "finding_id", "type", "actor", "actor_login", "sha")
    VALUES ("v_tenant_id", "p_finding", 'fix_claimed', 'human', "p_login", "v_sha");
  RETURN "v_at";
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "lgtmoose_decline_finding"("p_finding" uuid, "p_login" text, "p_reason" text, "p_author_allowed" boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  "v_tenant" uuid := "lgtmoose_current_tenant_id"();
  "v_sha" text;
  "v_tenant_id" uuid;
  "v_held" boolean;
BEGIN
  IF "p_login" IS NULL OR length(btrim("p_login")) = 0 OR length("p_login") > 100 THEN
    RAISE EXCEPTION 'a decline needs a login';
  END IF;
  IF "p_reason" IS NULL OR length(btrim("p_reason")) = 0 OR length("p_reason") > 2000 THEN
    RAISE EXCEPTION 'a decline needs a reason of at most 2000 characters';
  END IF;
  IF "v_tenant" IS NULL THEN
    RETURN false;
  END IF;
  -- The thread rule: the PR's author can't decline a protected or prompt_injection finding, nor
  -- another blocking one unless the caller checked decline.blocking_by and allows it.
  SELECT lower("p"."author") = lower("p_login")
         AND ("f"."rule_category" IN ('authz', 'tenant_scoping', 'money', 'secrets', 'prompt_injection')
              OR ("f"."severity" = 'blocking' AND NOT coalesce("p_author_allowed", false)))
    INTO "v_held"
    FROM "findings" "f" JOIN "pull_requests" "p" ON "p"."id" = "f"."pull_request_id"
   WHERE "f"."id" = "p_finding"
     AND "f"."tenant_id" = "v_tenant"
     AND "p"."tenant_id" = "v_tenant";
  IF "v_held" THEN
    RAISE EXCEPTION 'the pull request''s author can''t decline a blocking or protected finding';
  END IF;
  UPDATE "findings" SET "status" = 'declined', "updated_at" = now()
   WHERE "id" = "p_finding" AND "tenant_id" = "v_tenant" AND "source" IN ('self', 'verify') AND "status" IN ('open', 'outdated')
   RETURNING "raised_at_sha", "tenant_id" INTO "v_sha", "v_tenant_id";
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO "finding_events" ("tenant_id", "finding_id", "type", "actor", "actor_login", "sha", "reason", "learn_pending")
    VALUES ("v_tenant_id", "p_finding", 'declined', 'human', "p_login", "v_sha", btrim("p_reason"), true);
  RETURN true;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "lgtmoose_decline_finding"("p_finding" uuid, "p_login" text, "p_reason" text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN "lgtmoose_current_tenant_id"() IS NULL THEN false
    ELSE "lgtmoose_decline_finding"("p_finding", "p_login", "p_reason", false)
  END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "lgtmoose_claim_fix"(uuid, text) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION "lgtmoose_decline_finding"(uuid, text, text, boolean) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION "lgtmoose_decline_finding"(uuid, text, text) FROM PUBLIC;