import { redactSensitive } from "@lgtmoose/learnings";
import type { Finding } from "@lgtmoose/core";

/**
 * CI as review evidence (NIC-1240). The control task reads it; the sandbox never fetches it.
 * Check output and a fork's CI are untrusted, so this caps the text and redacts credentials
 * before it can reach a prompt or a summary.
 */

/** LGTMoose's own check (`CHECK_NAME` in @lgtmoose/poster): its output is not evidence. */
const OWN_CHECK = "lgtmoose";

/** Check-run conclusions that failed, as GitHub reports them. */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);

/** Conclusions the wait treats as passed, so a required check with one is not evidence. */
const PASSED_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/** Commit-status states that failed. `pending` is not evidence. */
const FAILED_STATES = new Set(["failure", "error"]);

export const CI_LIMITS = {
  signals: 20,
  annotations: 10,
  name: 100,
  state: 40,
  title: 200,
  summary: 1000,
  message: 500,
  path: 200,
  total: 12_000,
} as const;

/** One annotation on a failed check: a file, a line and the check's message. */
export interface CiAnnotation {
  path: string;
  line?: number;
  message: string;
}

/**
 * One failing check, or a required check that has not passed. `name` is the check-run name or
 * the commit-status context, exactly what a finding's `explains_check` must copy.
 */
export interface CiSignal {
  name: string;
  kind: "check" | "status";
  /** A check's conclusion or status, or a commit status's state. */
  state: string;
  title?: string;
  summary?: string;
  annotations: CiAnnotation[];
}

/** A check run as the checks API lists it, before its annotations are read. */
export interface RawCheckRun {
  id?: number;
  name: string;
  status: string;
  conclusion?: string;
  title?: string;
  summary?: string;
}

/** A commit status. `description` is the short text, not a log. */
export interface RawCommitStatus {
  context: string;
  state: string;
  description?: string;
}

/** An annotation as the reader normalized it. */
export interface RawAnnotation {
  path?: string;
  line?: number;
  message?: string;
}

export interface CitedCheck extends RawCheckRun {
  annotations: readonly RawAnnotation[];
}

function ownCheck(name: string): boolean {
  return name.trim().toLowerCase() === OWN_CHECK;
}

function requiredHas(required: readonly string[], name: string): boolean {
  const key = name.toLowerCase();
  return required.some((item) => item.toLowerCase() === key);
}

function passedCheck(run: RawCheckRun): boolean {
  return run.status === "completed" && PASSED_CONCLUSIONS.has(run.conclusion ?? "");
}

function checkState(run: RawCheckRun): string {
  if (run.status === "completed" && run.conclusion !== undefined && run.conclusion !== "") {
    return run.conclusion;
  }
  return run.status;
}

/**
 * Which checks are worth reading output for: failed check runs, required checks that have not
 * passed, and failed commit statuses. LGTMoose's own check is never one. Passing checks are
 * not. At most `CI_LIMITS.signals`, failures first.
 */
export function ciRunsToRead(
  runs: readonly RawCheckRun[],
  statuses: readonly RawCommitStatus[],
  required: readonly string[],
): { runs: RawCheckRun[]; statuses: RawCommitStatus[] } {
  const selected: RawCheckRun[] = [];
  const seen = new Set<string>();
  const take = (run: RawCheckRun) => {
    if (selected.length >= CI_LIMITS.signals) return;
    const key = run.name.trim().toLowerCase();
    if (key === "" || seen.has(key) || ownCheck(run.name)) return;
    seen.add(key);
    selected.push(run);
  };
  for (const run of runs) {
    if (FAILED_CONCLUSIONS.has(run.conclusion ?? "")) take(run);
  }
  for (const run of runs) {
    if (selected.length >= CI_LIMITS.signals) break;
    if (!requiredHas(required, run.name) || passedCheck(run)) continue;
    take(run);
  }
  const failed: RawCommitStatus[] = [];
  for (const status of statuses) {
    if (selected.length + failed.length >= CI_LIMITS.signals) break;
    if (!FAILED_STATES.has(status.state) || ownCheck(status.context)) continue;
    const key = status.context.trim().toLowerCase();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    failed.push(status);
  }
  return { runs: selected, statuses: failed };
}

function clean(
  text: string | undefined,
  max: number,
  options: { lines?: boolean } = {},
): string | undefined {
  if (text === undefined) return undefined;
  const redacted = redactSensitive(text).text;
  const flat = options.lines === true ? redacted.trim() : redacted.replace(/\s+/g, " ").trim();
  if (flat === "") return undefined;
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function measure(signals: readonly CiSignal[]): number {
  let total = 0;
  for (const signal of signals) {
    total += signal.name.length + signal.state.length;
    total += signal.title?.length ?? 0;
    total += signal.summary?.length ?? 0;
    for (const note of signal.annotations) total += note.path.length + note.message.length;
  }
  return total;
}

/** Drops text from the end until the signals fit the total budget. */
function fit(signals: readonly CiSignal[]): CiSignal[] {
  const next = signals.map((signal) => ({ ...signal, annotations: [...signal.annotations] }));
  let guard = 0;
  while (measure(next) > CI_LIMITS.total && next.length > 0 && guard < 10_000) {
    guard += 1;
    const last = next[next.length - 1];
    if (last === undefined) break;
    if (last.annotations.length > 0) {
      last.annotations.pop();
      continue;
    }
    if (last.summary !== undefined && last.summary.length > 80) {
      last.summary = `${last.summary.slice(0, 79)}…`;
      continue;
    }
    if (last.title !== undefined && last.title.length > 40) {
      last.title = `${last.title.slice(0, 39)}…`;
      continue;
    }
    next.pop();
  }
  return next;
}

function dedupe(signals: readonly CiSignal[]): CiSignal[] {
  const seen = new Set<string>();
  const next: CiSignal[] = [];
  for (const signal of signals) {
    const key = signal.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(signal);
  }
  return next;
}

/**
 * Caps and redacts signals already chosen. Run this on anything about to enter a prompt, including
 * a second time: redacting again leaves `[redacted …]` markers as they are.
 */
export function redactCiSignals(signals: readonly CiSignal[]): CiSignal[] {
  const next: CiSignal[] = [];
  for (const signal of signals) {
    const name = clean(signal.name, CI_LIMITS.name);
    const state = clean(signal.state, CI_LIMITS.state);
    if (name === undefined || state === undefined) continue;
    const title = clean(signal.title, CI_LIMITS.title);
    const summary = clean(signal.summary, CI_LIMITS.summary, { lines: true });
    const annotations: CiAnnotation[] = [];
    for (const note of signal.annotations) {
      if (annotations.length >= CI_LIMITS.annotations) break;
      const path = clean(note.path, CI_LIMITS.path);
      const message = clean(note.message, CI_LIMITS.message, { lines: true });
      if (path === undefined || message === undefined) continue;
      const line = note.line;
      annotations.push({
        path,
        message,
        ...(Number.isInteger(line) && (line ?? 0) > 0 ? { line } : {}),
      });
    }
    next.push({
      name,
      kind: signal.kind,
      state,
      ...(title === undefined ? {} : { title }),
      ...(summary === undefined ? {} : { summary }),
      annotations,
    });
  }
  return fit(dedupe(next));
}

/**
 * Every attacker-controlled string a signal shows the model, for the prompt-injection scan: the
 * check's name and annotation paths are attributes on the untrusted blocks, and the title, summary
 * and messages are the block text.
 */
export function ciSignalText(
  signal: Pick<CiSignal, "name" | "title" | "summary" | "annotations">,
): string {
  return [
    signal.name,
    signal.title,
    signal.summary,
    ...signal.annotations.flatMap((note) => [note.path, note.message]),
  ]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("\n");
}

/**
 * Turns the checks worth reading, with their annotations, into capped, redacted signals.
 * Does not fetch anything.
 */
export function presentCiEvidence(
  runs: readonly CitedCheck[],
  statuses: readonly RawCommitStatus[],
): CiSignal[] {
  const signals: CiSignal[] = [];
  for (const run of runs) {
    signals.push({
      name: run.name,
      kind: "check",
      state: checkState(run),
      ...(run.title === undefined ? {} : { title: run.title }),
      ...(run.summary === undefined ? {} : { summary: run.summary }),
      annotations: run.annotations.flatMap((note) => {
        if (note.path === undefined || note.message === undefined) return [];
        return [
          {
            path: note.path,
            message: note.message,
            ...(note.line === undefined ? {} : { line: note.line }),
          },
        ];
      }),
    });
  }
  for (const status of statuses) {
    signals.push({
      name: status.context,
      kind: "status",
      state: status.state,
      ...(status.description === undefined ? {} : { summary: status.description }),
      annotations: [],
    });
  }
  return redactCiSignals(signals);
}

/**
 * The names of the signals that failed (NIC-1716): a check run's failed conclusion or a commit
 * status's failed state. A required check that hasn't finished isn't one.
 */
export function failedCheckNames(signals: readonly CiSignal[]): string[] {
  return signals
    .filter((signal) =>
      (signal.kind === "check" ? FAILED_CONCLUSIONS : FAILED_STATES).has(signal.state),
    )
    .map((signal) => signal.name);
}

/** What the summary lists: the name, the state, and where the first annotation points. */
export function ciForSummary(
  signals: readonly CiSignal[],
): { name: string; state: string; path?: string; line?: number }[] {
  return signals.map((signal) => {
    const note = signal.annotations[0];
    return {
      name: signal.name,
      state: signal.state,
      ...(note?.path === undefined ? {} : { path: note.path }),
      ...(note?.line === undefined ? {} : { line: note.line }),
    };
  });
}

/**
 * Keeps `explains_check` only when it names one of these signals, using that signal's name.
 * A citation of anything else is dropped: the model may invent a check.
 */
export function linkExplainsCheck(signals: readonly { name: string }[], finding: Finding): Finding {
  const cited = finding.explains_check?.trim();
  if (cited === undefined || cited === "") {
    if (finding.explains_check === undefined) return finding;
    const rest: Finding = { ...finding };
    delete rest.explains_check;
    return rest;
  }
  const match = signals.find((signal) => signal.name.toLowerCase() === cited.toLowerCase());
  if (match === undefined) {
    const rest: Finding = { ...finding };
    delete rest.explains_check;
    return rest;
  }
  return match.name === finding.explains_check
    ? finding
    : { ...finding, explains_check: match.name };
}
