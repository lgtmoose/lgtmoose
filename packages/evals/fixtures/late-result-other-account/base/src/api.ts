export interface Invoice {
  id: string;
  totalCents: number;
}

export const api = {
  async listInvoices(accountId: string): Promise<Invoice[]> {
    const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/invoices`);
    if (!res.ok) throw new Error(`listInvoices: ${res.status}`);
    return (await res.json()) as Invoice[];
  },
};
