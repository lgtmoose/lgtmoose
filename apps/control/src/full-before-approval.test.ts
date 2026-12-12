import { describe, expect, it } from "vitest";
import {
  fullBeforeApproval,
  isLargePr,
  type FullBeforeApprovalInput,
  type ReviewHistoryEntry,
} from "./full-before-approval.js";

const first: ReviewHistoryEntry = { kind: "first", decision: "request_changes" };
const changes: ReviewHistoryEntry = { kind: "incremental", decision: "request_changes" };
const approved: ReviewHistoryEntry = { kind: "incremental", decision: "approve" };
const full: ReviewHistoryEntry = { kind: "full", decision: "request_changes" };
const open = { id: "f1", severity: "blocking", path: "src/a.ts", status: "open" } as const;

/** A large PR after its first review and an incremental run, with nothing holding approval. */
function input(overrides: Partial<FullBeforeApprovalInput> = {}): FullBeforeApprovalInput {
  return {
    changedLines: 500,
    largeLines: 400,
    history: [changes, first],
    findings: [],
    closable: new Set(),
    unchanged: new Set(),
    ...overrides,
  };
}

describe("isLargePr", () => {
  it("counts a PR at or over the threshold as large, never one GitHub gave no count for", () => {
    expect(isLargePr(400, 400)).toBe(true);
    expect(isLargePr(399, 400)).toBe(false);
    expect(isLargePr(undefined, 400)).toBe(false);
    expect(isLargePr(10_000, 0)).toBe(false);
  });
});

describe("fullBeforeApproval (NIC-1643)", () => {
  it("makes a large PR's run full after incremental runs since its last full review", () => {
    expect(fullBeforeApproval(input())).toBe(true);
    expect(fullBeforeApproval(input({ history: [changes, changes, changes, first] }))).toBe(true);
  });

  it("leaves a small PR's run, and one with the check turned off, as it was", () => {
    expect(fullBeforeApproval(input({ changedLines: 120 }))).toBe(false);
    expect(fullBeforeApproval(input({ largeLines: 0 }))).toBe(false);
    expect(fullBeforeApproval(input({ changedLines: undefined }))).toBe(false);
  });

  it("runs none when the last run read the whole PR", () => {
    expect(fullBeforeApproval(input({ history: [first] }))).toBe(false);
    expect(fullBeforeApproval(input({ history: [full, changes, first] }))).toBe(false);
  });

  it("runs at most one between approvals", () => {
    // A full review since the last approval: this cycle had its one.
    expect(fullBeforeApproval(input({ history: [changes, full, changes, first] }))).toBe(false);
    expect(fullBeforeApproval(input({ history: [changes, full, approved, changes, first] }))).toBe(
      false,
    );
    // One before the last approval belongs to an earlier cycle.
    expect(
      fullBeforeApproval(
        input({ history: [changes, { kind: "full", decision: "approve" }, changes, first] }),
      ),
    ).toBe(true);
  });

  it("doesn't make a run full again while the PR stays approved", () => {
    expect(fullBeforeApproval(input({ history: [approved, full, changes, first] }))).toBe(false);
  });

  it("leaves a run that can't approve as it was: a finding nothing can close holds it", () => {
    const stuck = { findings: [open], unchanged: new Set(["src/a.ts"]) };
    expect(fullBeforeApproval(input(stuck))).toBe(false);
    // Rechecked or replied to, its file moved, outdated already, or only a nit: it may close.
    expect(fullBeforeApproval(input({ ...stuck, closable: new Set(["f1"]) }))).toBe(true);
    expect(fullBeforeApproval(input({ ...stuck, unchanged: new Set() }))).toBe(true);
    expect(
      fullBeforeApproval(input({ ...stuck, findings: [{ ...open, status: "outdated" }] })),
    ).toBe(true);
    expect(fullBeforeApproval(input({ ...stuck, findings: [{ ...open, severity: "nit" }] }))).toBe(
      true,
    );
  });

  it("treats old runs without a decision, or no history, safely", () => {
    const old = (kind: ReviewHistoryEntry["kind"]) => ({ kind, decision: undefined });
    expect(fullBeforeApproval(input({ history: [old("incremental"), old("first")] }))).toBe(true);
    expect(fullBeforeApproval(input({ history: [old("full")] }))).toBe(false);
    expect(fullBeforeApproval(input({ history: [] }))).toBe(false);
    expect(fullBeforeApproval(input({ history: undefined }))).toBe(false);
  });
});
