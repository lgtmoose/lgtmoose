import type { Db } from "../db.js";

export async function sendInvoice(db: Db, invoiceId: string): Promise<void> {
  const invoice = await db.invoices.find(invoiceId);
  if (invoice === undefined || invoice.status !== "draft") return;
  await db.invoices.update(invoice.id, { status: "sent" });
}
