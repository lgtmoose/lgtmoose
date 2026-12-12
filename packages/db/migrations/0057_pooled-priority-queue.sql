CREATE TABLE "priority_review_queue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
	"lane" integer NOT NULL,
	"seq" bigserial NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"installation_id" integer NOT NULL,
	"repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"actor" text NOT NULL,
	"bot_actor" boolean DEFAULT false NOT NULL,
	"delivery_id" text NOT NULL,
	"estimated_units" numeric(12, 4) DEFAULT '1.0000' NOT NULL,
	"job_payload" jsonb NOT NULL,
	"check_run_id" bigint,
	"check_run_title" text,
	"estimated_start_at" timestamp with time zone,
	"last_eta_updated_at" timestamp with time zone,
	"dispatched_at" timestamp with time zone,
	"canceled_reason" text,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_pool_allowances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
	"billing_period" text NOT NULL,
	"monthly_units_limit" numeric(12, 4) NOT NULL,
	"monthly_units_used" numeric(12, 4) DEFAULT '0' NOT NULL,
	"monthly_units_reserved" numeric(12, 4) DEFAULT '0' NOT NULL,
	"burst_bucket_capacity" numeric(12, 4) NOT NULL,
	"burst_bucket_available" numeric(12, 4) NOT NULL,
	"burst_day" date NOT NULL,
	"max_concurrent_runs" integer DEFAULT 4 NOT NULL,
	"per_repo_daily_limit" numeric(12, 4),
	"per_person_daily_limit" numeric(12, 4),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_pool_sub_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
	"usage_day" date NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_key" text NOT NULL,
	"units_used" numeric(12, 4) DEFAULT '0' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dispatched_executions" ADD COLUMN "pool_reserved_units" numeric(12, 4);--> statement-breakpoint
ALTER TABLE "dispatched_executions" ADD COLUMN "pool_billing_period" text;--> statement-breakpoint
ALTER TABLE "dispatched_executions" ADD COLUMN "pool_settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "priority_review_queue" ADD CONSTRAINT "priority_review_queue_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_pool_allowances" ADD CONSTRAINT "tenant_pool_allowances_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_pool_sub_usage" ADD CONSTRAINT "tenant_pool_sub_usage_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "priority_review_queue_drain_idx" ON "priority_review_queue" USING btree ("tenant_id","status","lane","seq");--> statement-breakpoint
CREATE INDEX "priority_review_queue_pr_idx" ON "priority_review_queue" USING btree ("tenant_id","repo","pr_number","status");--> statement-breakpoint
CREATE UNIQUE INDEX "priority_review_queue_active_dedupe_key" ON "priority_review_queue" USING btree ("tenant_id","repo","pr_number","head_sha","lane") WHERE "priority_review_queue"."status" = 'queued';--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_pool_allowances_tenant_period_key" ON "tenant_pool_allowances" USING btree ("tenant_id","billing_period");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_pool_sub_usage_key" ON "tenant_pool_sub_usage" USING btree ("tenant_id","usage_day","scope_kind","scope_key");--> statement-breakpoint
ALTER TABLE "priority_review_queue" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "priority_review_queue" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "priority_review_queue"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "tenant_pool_allowances" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tenant_pool_allowances" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_pool_allowances"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());--> statement-breakpoint
ALTER TABLE "tenant_pool_sub_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tenant_pool_sub_usage" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_pool_sub_usage"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());