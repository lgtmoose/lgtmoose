CREATE TABLE "active_contributors" (
	"tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
	"billing_period" text NOT NULL,
	"contributor_key" text NOT NULL,
	"github_login" text NOT NULL,
	"github_user_id" bigint,
	"last_repo" text NOT NULL,
	"source_kind" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "active_contributors_tenant_id_billing_period_contributor_key_pk" PRIMARY KEY("tenant_id","billing_period","contributor_key")
);
--> statement-breakpoint
ALTER TABLE "active_contributors" ADD CONSTRAINT "active_contributors_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "active_contributors_tenant_period_idx" ON "active_contributors" USING btree ("tenant_id","billing_period");--> statement-breakpoint
CREATE INDEX "active_contributors_user_id_idx" ON "active_contributors" USING btree ("tenant_id","billing_period","github_user_id") WHERE "active_contributors"."github_user_id" is not null;--> statement-breakpoint
ALTER TABLE "active_contributors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "active_contributors" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "active_contributors"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());