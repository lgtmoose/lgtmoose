CREATE TABLE "verify_environment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
	"login" text NOT NULL,
	"source" text NOT NULL,
	"repo" text NOT NULL,
	"environment" text NOT NULL,
	"action" text NOT NULL,
	"names" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "verify_environment_events" ADD CONSTRAINT "verify_environment_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verify_environment_events_repo_idx" ON "verify_environment_events" USING btree ("tenant_id","repo","environment","created_at");--> statement-breakpoint
ALTER TABLE "verify_environment_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "verify_environment_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "verify_environment_events"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());
