export interface Bank {
  transfer(request: { accountId: string; amountCents: number }): Promise<{ transferId: string }>;
  /** Pulls a transfer back from the account it went to. Fails if the account didn't receive it. */
  reverse(request: { accountId: string; transferId: string }): Promise<void>;
}
