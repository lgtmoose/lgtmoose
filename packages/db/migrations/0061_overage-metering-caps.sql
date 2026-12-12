ALTER TABLE "dispatched_executions" ADD COLUMN "pool_overage_units" numeric(12, 4);--> statement-breakpoint
ALTER TABLE "tenant_pool_allowances" ADD COLUMN "overage_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_pool_allowances" ADD COLUMN "overage_units_cap" numeric(12, 4);--> statement-breakpoint
ALTER TABLE "tenant_pool_allowances" ADD COLUMN "overage_units_used" numeric(12, 4) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_pool_allowances" ADD COLUMN "overage_units_reserved" numeric(12, 4) DEFAULT '0' NOT NULL;