import type { SpendTurn } from "./spend.js";

export const SPEND_CSV_HEADER = [
  "started_at",
  "workspace",
  "channel",
  "person",
  "reserved_usd",
  "cost_usd",
  "state",
] as const;

/**
 * The month's turns as CSV (NIC-1635), one row each, oldest first. An unfinished turn has no
 * cost and the state `unfinished`: it is running, or it crashed (NIC-2267). A finished one is
 * `settled`. A turn tried again has a row for each try. A turn from before NIC-1633 has no
 * person. Each line ends in CRLF, as RFC 4180 has it.
 *
 * A field with a comma, a quote or a line break is quoted. A field that starts with `=`, `+`, `-`,
 * `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet doesn't run it as a formula.
 */
export function spendCsv(turns: readonly SpendTurn[]): string {
  const lines = [SPEND_CSV_HEADER.join(",")];
  for (const turn of turns) {
    lines.push(
      [
        turn.createdAt.toISOString(),
        turn.workspaceId,
        turn.channelId,
        turn.userId ?? "",
        String(turn.reservedUsd),
        turn.costUsd === null ? "" : String(turn.costUsd),
        turn.costUsd === null ? "unfinished" : "settled",
      ]
        .map(csvField)
        .join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** One CSV field: quoted when it must be, and kept from running as a spreadsheet formula. */
export function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
