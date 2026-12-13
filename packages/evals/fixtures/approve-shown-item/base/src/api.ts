export interface RefundRequest {
  id: string;
  customerName: string;
  amountCents: number;
}

export const api = {
  async approveRefund(id: string, reason: string): Promise<void> {
    const res = await fetch(`/api/refunds/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    if (!res.ok) throw new Error(`approveRefund: ${res.status}`);
  },
};
