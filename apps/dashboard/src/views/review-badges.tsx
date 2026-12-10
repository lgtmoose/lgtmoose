/**
 * The badges the Runs and Findings pages share: a run's status, its decision and a finding's
 * severity, each in the words the pages have always used, with a tone for how much it needs
 * looking at.
 */
import { outcomeLabel, runStatusLabel, type RunOutcome } from "@lgtmoose/core/agent-markdown";
import type { ReactNode } from "react";
import { severityLabel } from "../format.js";
import { Badge, type BadgeTone } from "../ui/kit.js";

const STATUS_TONES: Readonly<Record<string, BadgeTone>> = {
  queued: "accent",
  running: "accent",
  failed: "danger",
  turned_away: "warning",
};

/** A run status's tone: under way is accent, failed danger, turned away warning, else neutral. */
export function runStatusTone(status: string): BadgeTone {
  return STATUS_TONES[status] ?? "neutral";
}

const OUTCOME_TONES: Readonly<Record<string, BadgeTone>> = {
  approve: "accent",
  request_changes: "warning",
  comment: "neutral",
};

/** A decision's tone: approve is accent, changes requested warning, a comment neutral. */
export function outcomeTone(decision: RunOutcome): BadgeTone {
  return OUTCOME_TONES[decision] ?? "neutral";
}

const SEVERITY_TONES: Readonly<Record<string, BadgeTone>> = {
  blocking: "danger",
  should_fix: "warning",
};

/** A severity's tone: blocking is danger, should-fix warning, a nit neutral. */
export function severityTone(severity: string): BadgeTone {
  return SEVERITY_TONES[severity] ?? "neutral";
}

/** A run's status: "succeeded", or a turned-away run's reason (NIC-1221). */
export function RunStatusBadge({
  run,
}: {
  run: { status: string; turnedAway?: string | undefined };
}): ReactNode {
  return <Badge tone={runStatusTone(run.status)}>{runStatusLabel(run)}</Badge>;
}

/** A decision: "Comment (shadow)" (NIC-1145). */
export function DecisionBadge({
  decision,
  shadow,
}: {
  decision: RunOutcome;
  shadow: boolean;
}): ReactNode {
  return <Badge tone={outcomeTone(decision)}>{outcomeLabel(decision, shadow)}</Badge>;
}

/** A finding's severity: "Blocking", "Should fix" or "Nit". */
export function SeverityBadge({ severity }: { severity: string }): ReactNode {
  return <Badge tone={severityTone(severity)}>{severityLabel(severity)}</Badge>;
}
