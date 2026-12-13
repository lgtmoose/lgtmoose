export interface Invoice {
  id: string;
  number: string;
  customerAccountId: string;
  totalCents: number;
  status: "draft" | "sent" | "posted";
  ledgerEntryId?: string;
}

export interface Db {
  invoices: {
    find(id: string): Promise<Invoice | undefined>;
    update(id: string, patch: Partial<Invoice>): Promise<void>;
  };
}
