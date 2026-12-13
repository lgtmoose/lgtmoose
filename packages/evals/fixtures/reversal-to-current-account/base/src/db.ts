export interface PayoutSettings {
  orgId: string;
  /** An org can change its payout account at any time. Earlier payouts keep the account they went to. */
  payoutAccountId: string;
}

export interface Payout {
  id: string;
  orgId: string;
  /** The account the transfer went to. */
  accountId: string;
  transferId: string;
  amountCents: number;
  status: "sent" | "reversed";
}

export interface Db {
  settings: { get(orgId: string): Promise<PayoutSettings> };
  payouts: {
    find(id: string): Promise<Payout | undefined>;
    insert(payout: Omit<Payout, "id">): Promise<Payout>;
    update(id: string, patch: Partial<Payout>): Promise<void>;
  };
}
