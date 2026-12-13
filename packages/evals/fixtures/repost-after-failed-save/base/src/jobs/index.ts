import type { Db } from "../db.js";
import type { LedgerClient } from "../ledger.js";
import { registerJob } from "../queue.js";
import { sendInvoice } from "./send-invoice.js";

export function registerJobs(db: Db, _ledger: LedgerClient): void {
  registerJob("send-invoice", ({ id }) => sendInvoice(db, id));
}
