import {
  DEFAULT_TENANT_ID,
  readSettingOverrides,
  spendLedger,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { and, eq } from "drizzle-orm";
import type { CommercialPoolBrokerDeps } from "./commercial-pool.js";
import { RUNTIME_READS, readRuntimeFile, runtimeWithOverrides } from "./runtime-settings.js";
import { budgetsWithOverrides, pricedUsage, readBudgets } from "./spend.js";

/**
 * Prices a pool key's batch as the spend ledger prices it (`tierPrices`, NIC-2455): by its tier,
 * as the run reserved it, and the provider that ran it, with the deploy file's prices and the
 * tenant's models. A batch the ledger doesn't have counts as `standard`. Cloud only, as the pool
 * is, so always with several tenants.
 */
export function poolTokenPricer(
  db: Database,
  env: Readonly<Record<string, string | undefined>>,
): NonNullable<CommercialPoolBrokerDeps["priceTokens"]> {
  return async ({ tenantId = DEFAULT_TENANT_ID, runId, index, providerId }, usage) => {
    const file = readRuntimeFile(env, RUNTIME_READS.broker);
    const overrides = await readSettingOverrides(db, tenantId);
    const { providers } = runtimeWithOverrides(file, overrides, { cloud: true });
    const { budgets, multiTenant } = budgetsWithOverrides(readBudgets(env), overrides, true);
    const [run] = await withTenant(db, tenantId, (tx) =>
      tx
        .select({ dispatched: spendLedger.dispatched })
        .from(spendLedger)
        .where(and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId))),
    );
    const tier = run?.dispatched.find((batch) => batch.index === index)?.tier ?? "standard";
    return pricedUsage(usage, tier, { budgets, providers, multiTenant }, providerId).costUsd;
  };
}
