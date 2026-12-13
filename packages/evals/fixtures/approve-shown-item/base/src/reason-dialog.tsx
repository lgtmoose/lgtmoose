import { useState } from "react";

/** Asks for a reason. Stays open while the user types, for as long as they take. */
export function ReasonDialog(props: { open: boolean; onSubmit: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  if (!props.open) return null;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit(reason);
      }}
    >
      <textarea value={reason} onChange={(event) => setReason(event.target.value)} />
      <button type="submit">Approve</button>
    </form>
  );
}
