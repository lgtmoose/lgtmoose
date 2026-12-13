export interface LedgerEntry {
  accountId: string;
  amountCents: number;
  memo: string;
  /**
   * The ledger posts a request with the same key at most once, and returns the first entry for
   * repeats. Without one, every request is a new entry.
   */
  idempotencyKey?: string;
}

export interface LedgerClient {
  /** Throws when no answer came in time; the entry may still have been posted. */
  post(entry: LedgerEntry): Promise<{ entryId: string }>;
}
