import type { Db } from "../db.js";
import type { LedgerClient } from "../ledger.js";
import { registerJob } from "../queue.js";
import { postInvoice } from "./post-invoice.js";
import { sendInvoice } from "./send-invoice.js";

export function registerJobs(db: Db, ledger: LedgerClient): void {
  registerJob("send-invoice", ({ id }) => sendInvoice(db, id));
  registerJob("post-invoice", ({ id }) => postInvoice(db, ledger, id));
}
