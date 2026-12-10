import type { ReactNode } from "react";

/**
 * How much of a cap is used, as a bar: the browser's own `<meter>`, so the page needs no inline
 * style (the dashboard's CSP allows none). From 80% it shows as nearly used up, and full at or
 * past the cap; the text beside it says the amounts.
 */
export function Meter({ share, label }: { share: number; label: string }): ReactNode {
  return (
    <meter
      className="meter"
      min={0}
      max={1}
      low={0.8}
      high={0.999}
      optimum={0}
      value={Math.min(Math.max(share, 0), 1)}
      aria-label={label}
    />
  );
}
