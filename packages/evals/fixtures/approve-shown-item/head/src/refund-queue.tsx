import { useState } from "react";
import { api } from "./api.js";
import { ReasonDialog } from "./reason-dialog.js";
import { useLiveRefunds } from "./use-live-refunds.js";

export function RefundQueue() {
  const refunds = useLiveRefunds();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const selected = refunds[selectedIndex];

  async function approve(reason: string) {
    if (selected === undefined) return;
    await api.approveRefund(selected.id, reason);
    setDialogOpen(false);
  }

  return (
    <div>
      <ul>
        {refunds.map((refund, index) => (
          <li key={refund.id}>
            <button type="button" onClick={() => setSelectedIndex(index)}>
              {refund.customerName}
            </button>
          </li>
        ))}
      </ul>
      {selected !== undefined && (
        <button type="button" onClick={() => setDialogOpen(true)}>
          Approve {selected.customerName}
        </button>
      )}
      <ReasonDialog open={dialogOpen} onSubmit={approve} />
    </div>
  );
}
