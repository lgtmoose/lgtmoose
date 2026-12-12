CREATE TABLE "tenant_repositories" (
	"tenant_id" uuid DEFAULT '00000000-0000-0000-0000-000000000000' NOT NULL,
	"repo" text NOT NULL,
	"github_repo_id" bigint,
	"private" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_repositories_tenant_id_repo_pk" PRIMARY KEY("tenant_id","repo")
);
--> statement-breakpoint
ALTER TABLE "tenant_repositories" ADD CONSTRAINT "tenant_repositories_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tenant_repositories_github_repo_idx" ON "tenant_repositories" USING btree ("tenant_id","github_repo_id");--> statement-breakpoint
ALTER TABLE "tenant_repositories" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tenant_repositories" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenant_repositories"
  FOR ALL
  USING ("tenant_id" = "lgtmoose_current_tenant_id"())
  WITH CHECK ("tenant_id" = "lgtmoose_current_tenant_id"());