import type { Db } from "../db.js";
import type { LedgerClient } from "../ledger.js";

export async function postInvoice(db: Db, ledger: LedgerClient, invoiceId: string): Promise<void> {
  const invoice = await db.invoices.find(invoiceId);
  if (invoice === undefined || invoice.status === "posted") return;

  // A retry, after a lost answer or a failed update below, sends the same key and gets the
  // first entry back instead of a second one.
  const { entryId } = await ledger.post({
    accountId: invoice.customerAccountId,
    amountCents: invoice.totalCents,
    memo: `Invoice ${invoice.number}`,
    idempotencyKey: `invoice:${invoice.id}`,
  });

  await db.invoices.update(invoice.id, { status: "posted", ledgerEntryId: entryId });
}
