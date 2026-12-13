import { useRef, useState } from "react";
import { api } from "./api.js";

/** Pays an amount. The Pay button shows the error and lets the user try again. */
export function usePay(onPaid: (paymentId: string) => void) {
  const keyRef = useRef<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  async function pay(amountCents: number) {
    keyRef.current ??= crypto.randomUUID();
    setError(undefined);
    try {
      const { paymentId } = await api.pay({ amountCents, idempotencyKey: keyRef.current });
      onPaid(paymentId);
    } catch {
      setError("The payment didn't go through. Try again.");
    } finally {
      keyRef.current = undefined;
    }
  }

  return { pay, error };
}
