export const api = {
  /**
   * Charges the saved card. The server charges a request with the same idempotency key at most
   * once and returns the first result for repeats. Throws on a network error or a timeout, when
   * the charge may still have gone through.
   */
  async pay(request: { amountCents: number; idempotencyKey: string }): Promise<{ paymentId: string }> {
    const res = await fetch("/api/payments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`pay: ${res.status}`);
    return (await res.json()) as { paymentId: string };
  },
};
