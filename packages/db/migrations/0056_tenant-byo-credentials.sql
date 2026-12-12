CREATE TABLE "tenant_byo_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
	"kind" text NOT NULL,
	"secret_name" text NOT NULL,
	"fingerprint" text NOT NULL,
	"role_arn" text,
	"external_id" text,
	"region" text,
	"fallback_to_pool" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"last_verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tenant_byo_credentials" ADD CONSTRAINT "tenant_byo_credentials_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_byo_credentials_tenant_kind_key" ON "tenant_byo_credentials" USING btree ("tenant_id","kind");--> statement-breakpoint
CREATE INDEX "tenant_byo_credentials_tenant_status_idx" ON "tenant_byo_credentials" USING btree ("tenant_id","status");--> statement-breakpoint
ALTER TABLE "tenant_byo_credentials" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tenant_byo_credentials" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_byo_credentials"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());