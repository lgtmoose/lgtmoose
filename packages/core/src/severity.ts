export const SEVERITIES = ["blocking", "should_fix", "nit"] as const;

export type Severity = (typeof SEVERITIES)[number];

/** Lower rank means more severe. Used to sort findings, most severe first. */
export function severityRank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}

/** How each severity reads in finding comments, the review body and the summary. */
export const SEVERITY_TEXT: Record<Severity, string> = {
  blocking: "Blocking",
  should_fix: "Should fix",
  nit: "Nit",
};

/** The icon shown before a severity's text, so findings can be told apart at a glance. */
export const SEVERITY_ICON: Record<Severity, string> = {
  blocking: "🔴",
  should_fix: "🟠",
  nit: "🔵",
};

export function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}
