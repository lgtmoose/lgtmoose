import { useEffect, useState } from "react";
import type { RefundRequest } from "./api.js";

/**
 * Open refund requests, oldest first, polled every 10 seconds. Requests leave the list once
 * anyone handles them, so the request at an index can change after a poll.
 */
export function useLiveRefunds(): RefundRequest[] {
  const [refunds, setRefunds] = useState<RefundRequest[]>([]);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const res = await fetch("/api/refunds?status=open");
      if (res.ok && active) setRefunds((await res.json()) as RefundRequest[]);
    };
    void load();
    const timer = setInterval(load, 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  return refunds;
}
