CREATE TYPE "public"."tenant_plan" AS ENUM('open_source', 'trial', 'pro', 'business', 'enterprise', 'self_hosted');--> statement-breakpoint
CREATE TYPE "public"."tenant_status" AS ENUM('pending', 'trial', 'active', 'suspended', 'deleted');--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_installation_id" bigint,
	"github_account_id" bigint,
	"login" text NOT NULL,
	"account_type" text NOT NULL,
	"plan" "tenant_plan" DEFAULT 'trial' NOT NULL,
	"status" "tenant_status" DEFAULT 'active' NOT NULL,
	"limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_github_installation_id_key" ON "tenants" USING btree ("github_installation_id") WHERE "tenants"."github_installation_id" is not null;--> statement-breakpoint
CREATE INDEX "tenants_github_account_idx" ON "tenants" USING btree ("github_account_id");--> statement-breakpoint
CREATE INDEX "tenants_status_idx" ON "tenants" USING btree ("status");--> statement-breakpoint
INSERT INTO "tenants" ("id", "login", "account_type", "plan", "status") VALUES ('00000000-0000-0000-0000-000000000000', 'default', 'SelfHosted', 'self_hosted', 'active') ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
DROP INDEX "dashboard_sessions_expires_idx";--> statement-breakpoint
DROP INDEX "dispatched_executions_active_idx";--> statement-breakpoint
DROP INDEX "feedback_finding_actor_reaction_key";--> statement-breakpoint
DROP INDEX "files_reviewed_run_path_key";--> statement-breakpoint
DROP INDEX "finding_events_finding_idx";--> statement-breakpoint
DROP INDEX "finding_events_learn_pending_idx";--> statement-breakpoint
DROP INDEX "findings_pull_request_fingerprint_key";--> statement-breakpoint
DROP INDEX "findings_open_idx";--> statement-breakpoint
DROP INDEX "job_queue_dedupe_key";--> statement-breakpoint
DROP INDEX "job_queue_waiting_idx";--> statement-breakpoint
DROP INDEX "learning_bootstrap_items_bootstrap_idx";--> statement-breakpoint
DROP INDEX "learning_bootstraps_repo_idx";--> statement-breakpoint
DROP INDEX "learning_bootstraps_active_key";--> statement-breakpoint
DROP INDEX "learning_events_learning_idx";--> statement-breakpoint
DROP INDEX "learning_syncs_repo_idx";--> statement-breakpoint
DROP INDEX "learnings_scope_idx";--> statement-breakpoint
DROP INDEX "learnings_source_comment_key";--> statement-breakpoint
DROP INDEX "local_executions_name_key";--> statement-breakpoint
DROP INDEX "local_executions_running_idx";--> statement-breakpoint
DROP INDEX "named_check_decisions_pr_name_key";--> statement-breakpoint
DROP INDEX "named_check_overrides_pr_name_key";--> statement-breakpoint
DROP INDEX "pending_replies_comment_key";--> statement-breakpoint
DROP INDEX "pending_replies_pull_request_idx";--> statement-breakpoint
DROP INDEX "provider_usage_provider_idx";--> statement-breakpoint
DROP INDEX "provider_usage_person_idx";--> statement-breakpoint
DROP INDEX "pull_requests_repo_number_key";--> statement-breakpoint
DROP INDEX "review_runs_pull_request_idx";--> statement-breakpoint
DROP INDEX "setting_events_key_idx";--> statement-breakpoint
DROP INDEX "spend_ledger_month_idx";--> statement-breakpoint
DROP INDEX "spend_ledger_repo_month_idx";--> statement-breakpoint
DROP INDEX "spend_ledger_pr_day_idx";--> statement-breakpoint
DROP INDEX "spend_ledger_unsettled_idx";--> statement-breakpoint
DROP INDEX "verify_runs_request_idx";--> statement-breakpoint
DROP INDEX "verify_runs_pull_idx";--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" DROP CONSTRAINT "pull_request_dispatches_repo_number_pk";--> statement-breakpoint
ALTER TABLE "artifacts" DROP CONSTRAINT "artifacts_pkey";--> statement-breakpoint
ALTER TABLE "learning_sync_checks" DROP CONSTRAINT "learning_sync_checks_pkey";--> statement-breakpoint
ALTER TABLE "provider_cooldowns" DROP CONSTRAINT "provider_cooldowns_pkey";--> statement-breakpoint
ALTER TABLE "settings" DROP CONSTRAINT "settings_pkey";--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "dashboard_sessions" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "dispatched_executions" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "feedback" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "files_reviewed" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "finding_events" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "findings" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "job_queue" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_bootstrap_items" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_bootstraps" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_events" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_sync_checks" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_syncs" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "learnings" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "local_executions" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "named_check_decisions" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "named_check_overrides" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_replies" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_cooldowns" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_usage" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "review_runs" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "setting_events" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "spend_ledger" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "verify_runs" ADD COLUMN "tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_tenant_id_key_pk" PRIMARY KEY("tenant_id","key");--> statement-breakpoint
ALTER TABLE "learning_sync_checks" ADD CONSTRAINT "learning_sync_checks_tenant_id_repo_pk" PRIMARY KEY("tenant_id","repo");--> statement-breakpoint
ALTER TABLE "provider_cooldowns" ADD CONSTRAINT "provider_cooldowns_tenant_id_provider_id_pk" PRIMARY KEY("tenant_id","provider_id");--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD CONSTRAINT "pull_request_dispatches_tenant_id_repo_number_pk" PRIMARY KEY("tenant_id","repo","number");--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_tenant_id_key_pk" PRIMARY KEY("tenant_id","key");--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_sessions" ADD CONSTRAINT "dashboard_sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispatched_executions" ADD CONSTRAINT "dispatched_executions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files_reviewed" ADD CONSTRAINT "files_reviewed_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finding_events" ADD CONSTRAINT "finding_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_queue" ADD CONSTRAINT "job_queue_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_bootstrap_items" ADD CONSTRAINT "learning_bootstrap_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_bootstraps" ADD CONSTRAINT "learning_bootstraps_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_events" ADD CONSTRAINT "learning_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_sync_checks" ADD CONSTRAINT "learning_sync_checks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_syncs" ADD CONSTRAINT "learning_syncs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learnings" ADD CONSTRAINT "learnings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "local_executions" ADD CONSTRAINT "local_executions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "named_check_decisions" ADD CONSTRAINT "named_check_decisions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "named_check_overrides" ADD CONSTRAINT "named_check_overrides_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_replies" ADD CONSTRAINT "pending_replies_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_cooldowns" ADD CONSTRAINT "provider_cooldowns_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_usage" ADD CONSTRAINT "provider_usage_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_dispatches" ADD CONSTRAINT "pull_request_dispatches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_runs" ADD CONSTRAINT "review_runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setting_events" ADD CONSTRAINT "setting_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_ledger" ADD CONSTRAINT "spend_ledger_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify_runs" ADD CONSTRAINT "verify_runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dashboard_sessions_expires_idx" ON "dashboard_sessions" USING btree ("tenant_id","expires_at");--> statement-breakpoint
CREATE INDEX "dispatched_executions_active_idx" ON "dispatched_executions" USING btree ("tenant_id","repo","number") WHERE "dispatched_executions"."stopped_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_finding_actor_reaction_key" ON "feedback" USING btree ("tenant_id","finding_id","actor","reaction");--> statement-breakpoint
CREATE UNIQUE INDEX "files_reviewed_run_path_key" ON "files_reviewed" USING btree ("tenant_id","run_id","path");--> statement-breakpoint
CREATE INDEX "finding_events_finding_idx" ON "finding_events" USING btree ("tenant_id","finding_id","created_at");--> statement-breakpoint
CREATE INDEX "finding_events_learn_pending_idx" ON "finding_events" USING btree ("tenant_id","created_at") WHERE "finding_events"."learn_pending";--> statement-breakpoint
CREATE UNIQUE INDEX "findings_pull_request_fingerprint_key" ON "findings" USING btree ("tenant_id","pull_request_id","fingerprint");--> statement-breakpoint
CREATE INDEX "findings_open_idx" ON "findings" USING btree ("tenant_id","pull_request_id") WHERE "findings"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "job_queue_dedupe_key" ON "job_queue" USING btree ("tenant_id","queue","dedupe_id");--> statement-breakpoint
CREATE INDEX "job_queue_waiting_idx" ON "job_queue" USING btree ("tenant_id","queue","group_id","id") WHERE "job_queue"."done_at" is null;--> statement-breakpoint
CREATE INDEX "learning_bootstrap_items_bootstrap_idx" ON "learning_bootstrap_items" USING btree ("tenant_id","bootstrap_id");--> statement-breakpoint
CREATE INDEX "learning_bootstraps_repo_idx" ON "learning_bootstraps" USING btree ("tenant_id","repo","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "learning_bootstraps_active_key" ON "learning_bootstraps" USING btree ("tenant_id","repo") WHERE "learning_bootstraps"."status" in ('requested', 'running');--> statement-breakpoint
CREATE INDEX "learning_events_learning_idx" ON "learning_events" USING btree ("tenant_id","learning_id","seq");--> statement-breakpoint
CREATE INDEX "learning_syncs_repo_idx" ON "learning_syncs" USING btree ("tenant_id","repo","created_at");--> statement-breakpoint
CREATE INDEX "learnings_scope_idx" ON "learnings" USING btree ("tenant_id","org","repo","status");--> statement-breakpoint
CREATE UNIQUE INDEX "learnings_source_comment_key" ON "learnings" USING btree ("tenant_id","source_repo","source_comment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "local_executions_name_key" ON "local_executions" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE INDEX "local_executions_running_idx" ON "local_executions" USING btree ("tenant_id","created_at") WHERE "local_executions"."status" = 'RUNNING';--> statement-breakpoint
CREATE UNIQUE INDEX "named_check_decisions_pr_name_key" ON "named_check_decisions" USING btree ("tenant_id","repo","pr_number","name");--> statement-breakpoint
CREATE UNIQUE INDEX "named_check_overrides_pr_name_key" ON "named_check_overrides" USING btree ("tenant_id","repo","pr_number","name");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_replies_comment_key" ON "pending_replies" USING btree ("tenant_id","github_comment_id");--> statement-breakpoint
CREATE INDEX "pending_replies_pull_request_idx" ON "pending_replies" USING btree ("tenant_id","pull_request_id","status","created_at");--> statement-breakpoint
CREATE INDEX "provider_usage_provider_idx" ON "provider_usage" USING btree ("tenant_id","provider_id","created_at");--> statement-breakpoint
CREATE INDEX "provider_usage_person_idx" ON "provider_usage" USING btree ("tenant_id","person_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pull_requests_repo_number_key" ON "pull_requests" USING btree ("tenant_id","repo","number");--> statement-breakpoint
CREATE INDEX "review_runs_pull_request_idx" ON "review_runs" USING btree ("tenant_id","pull_request_id","created_at");--> statement-breakpoint
CREATE INDEX "setting_events_key_idx" ON "setting_events" USING btree ("tenant_id","key","created_at");--> statement-breakpoint
CREATE INDEX "spend_ledger_month_idx" ON "spend_ledger" USING btree ("tenant_id","month");--> statement-breakpoint
CREATE INDEX "spend_ledger_repo_month_idx" ON "spend_ledger" USING btree ("tenant_id","repo","month");--> statement-breakpoint
CREATE INDEX "spend_ledger_pr_day_idx" ON "spend_ledger" USING btree ("tenant_id","repo","pr_number","day");--> statement-breakpoint
CREATE INDEX "spend_ledger_unsettled_idx" ON "spend_ledger" USING btree ("tenant_id","settled","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "verify_runs_request_idx" ON "verify_runs" USING btree ("tenant_id","repo","pr_number","request_key");--> statement-breakpoint
CREATE INDEX "verify_runs_pull_idx" ON "verify_runs" USING btree ("tenant_id","repo","pr_number","created_at");