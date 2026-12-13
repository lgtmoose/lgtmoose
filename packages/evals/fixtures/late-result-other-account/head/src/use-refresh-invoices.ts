import { useCallback } from "react";
import { api } from "./api.js";
import { cache } from "./cache.js";
import { getActiveAccountId, useActiveAccountId } from "./session.js";

/** Reloads the invoice list, for the Refresh button. */
export function useRefreshInvoices(): () => Promise<void> {
  const accountId = useActiveAccountId();
  return useCallback(async () => {
    const invoices = await api.listInvoices(accountId);
    cache.set(getActiveAccountId(), "invoices", invoices);
  }, [accountId]);
}
