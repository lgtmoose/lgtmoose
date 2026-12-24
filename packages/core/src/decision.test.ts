import { describe, expect, it } from "vitest";
import {
  DEFAULT_DECISION_CONFIG,
  countFindings,
  decide,
  type DecisionConfig,
  type DecisionContext,
  type OpenFinding,
} from "./decision.js";
import type { Severity } from "./severity.js";

const CLEAN: DecisionContext = { complete: true, injectionFlagged: false, headMoved: false };

const open = (...severities: Severity[]): OpenFinding[] =>
  severities.map((severity) => ({ severity }));

function config(gate: Partial<DecisionConfig["gate"]> = {}): DecisionConfig {
  return {
    gate: { ...DEFAULT_DECISION_CONFIG.gate, ...gate },
    labels: { pending: "needs-review", changes: "changes-requested", approved: "lgtm" },
  };
}

describe("decide", () => {
  it("requests changes when a blocking finding is open", () => {
    expect(decide(open("nit", "blocking", "should_fix"), CLEAN, config())).toEqual({
      outcome: "request_changes",
      event: "REQUEST_CHANGES",
      label: "changes-requested",
      conclusion: "failure",
      holds: [],
      counts: { blocking: 1, should_fix: 1, nit: 1 },
    });
  });

  it("comments when only should-fix findings are open, with the pending label and a neutral check", () => {
    expect(decide(open("should_fix", "nit"), CLEAN, config())).toMatchObject({
      outcome: "comment",
      event: "COMMENT",
      label: "needs-review",
      conclusion: "neutral",
    });
  });

  it("never sets the changes label on a comment, whatever the findings and holds (NIC-1531)", () => {
    const contexts = [CLEAN, { ...CLEAN, complete: false }, { ...CLEAN, injectionFlagged: true }];
    const gates = [config(), config({ approve: false }), config({ check_run: "optional" })];
    for (const context of contexts) {
      for (const gate of gates) {
        for (const findings of [open(), open("nit"), open("should_fix", "nit")]) {
          const decision = decide(findings, context, gate);
          if (decision.event === "COMMENT") expect(decision.label).not.toBe("changes-requested");
        }
      }
    }
    expect(decide(open("should_fix"), CLEAN, config({ approve: false }))).toMatchObject({
      outcome: "comment",
      label: "needs-review",
    });
  });

  it("approves when only nits are open, or nothing is", () => {
    for (const findings of [open("nit", "nit"), open()]) {
      expect(decide(findings, CLEAN, config())).toMatchObject({
        outcome: "approve",
        event: "APPROVE",
        label: "lgtm",
        conclusion: "success",
        holds: [],
      });
    }
  });

  it("counts findings from other reviewers the same way, whatever else they carry", () => {
    const fromOthers = [{ severity: "blocking" as const, source: "human" }];
    expect(decide(fromOthers, CLEAN).outcome).toBe("request_changes");
  });

  it.each([
    ["incomplete", { ...CLEAN, complete: false }, ["incomplete"]],
    ["prompt injection", { ...CLEAN, injectionFlagged: true }, ["prompt_injection"]],
    [
      "both",
      { ...CLEAN, complete: false, injectionFlagged: true },
      ["incomplete", "prompt_injection"],
    ],
  ])("never approves a clean review that is held (%s)", (_, context, holds) => {
    expect(decide(open("nit"), context, config())).toEqual({
      outcome: "comment",
      event: "COMMENT",
      label: "needs-review",
      conclusion: "action_required",
      holds,
      counts: { blocking: 0, should_fix: 0, nit: 1 },
    });
  });

  it("asks a person to look when a held review also has should-fix findings", () => {
    const held = { ...CLEAN, complete: false };
    expect(decide(open("should_fix"), held, config())).toMatchObject({
      event: "COMMENT",
      label: "needs-review",
      conclusion: "action_required",
      holds: ["incomplete"],
    });
  });

  it("still requests changes on a held review with a blocking finding", () => {
    const held = { ...CLEAN, injectionFlagged: true };
    expect(decide(open("blocking"), held, config())).toMatchObject({
      event: "REQUEST_CHANGES",
      conclusion: "failure",
      holds: ["prompt_injection"],
    });
  });

  it("skips the decision when the head moved: COMMENT, labels left alone", () => {
    const moved = { ...CLEAN, headMoved: true, complete: false };
    expect(decide(open("blocking"), moved, config())).toEqual({
      outcome: "skipped",
      event: "COMMENT",
      label: undefined,
      conclusion: "action_required",
      holds: [],
      counts: { blocking: 1, should_fix: 0, nit: 0 },
    });
  });

  // NIC-2113
  it("never approves a draft, and lists that hold alone, only when it's what holds", () => {
    const draft = { ...CLEAN, draft: true, fullReviewRequired: true, humanApprovalRequired: true };
    expect(decide(open("nit"), draft, config())).toMatchObject({
      event: "COMMENT",
      label: "needs-review",
      conclusion: "action_required",
      holds: ["draft"],
    });
    expect(decide(open(), draft, config({ approve: false }))).toMatchObject({
      label: "needs-review",
      conclusion: "action_required",
      holds: ["approve_disabled", "draft"],
    });
    expect(decide(open("blocking"), draft, config())).toMatchObject({
      event: "REQUEST_CHANGES",
      holds: [],
    });
    expect(decide(open(), { ...draft, complete: false }, config()).holds).toEqual(["incomplete"]);
  });

  // NIC-1643: a large PR's head that no full review has read.
  describe("a full review required", () => {
    const waiting = { ...CLEAN, fullReviewRequired: true };

    it("comments instead of approving, with the pending label and a check that holds", () => {
      expect(decide(open("nit"), waiting, config())).toEqual({
        outcome: "comment",
        event: "COMMENT",
        label: "needs-review",
        conclusion: "action_required",
        holds: ["full_review_required"],
        counts: { blocking: 0, should_fix: 0, nit: 1 },
      });
      // With approving turned off, the hold wins over the approved label and a passing check.
      expect(decide(open(), waiting, config({ approve: false }))).toMatchObject({
        label: "needs-review",
        conclusion: "action_required",
        holds: ["approve_disabled", "full_review_required"],
      });
      // An optional check never holds a merge.
      expect(decide(open(), waiting, config({ check_run: "optional" })).conclusion).toBe("neutral");
    });

    it("is listed only when it's what keeps the run from approving", () => {
      expect(decide(open("blocking"), waiting, config()).holds).toEqual([]);
      expect(decide(open("should_fix"), waiting, config())).toMatchObject({
        conclusion: "neutral",
        holds: [],
      });
      expect(decide(open(), { ...waiting, complete: false }, config()).holds).toEqual([
        "incomplete",
      ]);
    });
  });

  // NIC-1983: a PR that `gate.human_approval` leaves to a person.
  describe("a person's approval required", () => {
    const waiting = { ...CLEAN, humanApprovalRequired: true };

    it("comments instead of approving, with the pending label and a neutral check", () => {
      expect(decide(open("nit"), waiting, config())).toEqual({
        outcome: "comment",
        event: "COMMENT",
        label: "needs-review",
        // Not action_required: a person's approval starts no run that could clear it.
        conclusion: "neutral",
        holds: ["human_approval_required"],
        counts: { blocking: 0, should_fix: 0, nit: 1 },
      });
      expect(decide(open(), waiting, config({ approve: false }))).toMatchObject({
        outcome: "comment",
        event: "COMMENT",
        label: "needs-review",
        conclusion: "neutral",
        holds: ["approve_disabled", "human_approval_required"],
      });
      expect(decide(open(), waiting, config({ check_run: "off" })).conclusion).toBeUndefined();
    });

    it("gives way to findings, the other holds and a moved head", () => {
      expect(decide(open("blocking"), waiting, config())).toMatchObject({
        event: "REQUEST_CHANGES",
        conclusion: "failure",
        holds: [],
      });
      expect(decide(open("should_fix"), waiting, config())).toMatchObject({
        event: "COMMENT",
        conclusion: "neutral",
        holds: [],
      });
      expect(decide(open(), { ...waiting, complete: false }, config())).toMatchObject({
        conclusion: "action_required",
        holds: ["incomplete"],
      });
      expect(decide(open(), { ...waiting, injectionFlagged: true }, config())).toMatchObject({
        conclusion: "action_required",
        holds: ["prompt_injection"],
      });
      expect(decide(open(), { ...waiting, headMoved: true }, config()).outcome).toBe("skipped");
    });

    it("lets a full review go first, which keeps action_required", () => {
      // The reconciler queues the full review only when it's the one hold listed.
      expect(decide(open(), { ...waiting, fullReviewRequired: true }, config())).toMatchObject({
        event: "COMMENT",
        conclusion: "action_required",
        holds: ["full_review_required"],
      });
    });
  });

  describe("gate.approve: false", () => {
    const noApprove = config({ approve: false });

    it("comments instead of approving, but keeps the approved label and a passing check", () => {
      expect(decide(open(), CLEAN, noApprove)).toMatchObject({
        outcome: "approve",
        event: "COMMENT",
        label: "lgtm",
        conclusion: "success",
        holds: ["approve_disabled"],
      });
    });

    it("lists the setting alongside other holds", () => {
      const held = { ...CLEAN, complete: false };
      expect(decide(open(), held, noApprove).holds).toEqual(["incomplete", "approve_disabled"]);
    });

    it("doesn't change a request for changes", () => {
      expect(decide(open("blocking"), CLEAN, noApprove).event).toBe("REQUEST_CHANGES");
    });
  });

  describe("gate.check_run", () => {
    it("makes failing and held checks neutral when optional", () => {
      const optional = config({ check_run: "optional" });
      expect(decide(open("blocking"), CLEAN, optional).conclusion).toBe("neutral");
      expect(decide(open(), { ...CLEAN, complete: false }, optional).conclusion).toBe("neutral");
      expect(decide(open("should_fix"), CLEAN, optional).conclusion).toBe("neutral");
      expect(decide(open(), CLEAN, optional).conclusion).toBe("success");
      expect(decide(open(), { ...CLEAN, headMoved: true }, optional).conclusion).toBe("neutral");
    });

    it("posts no check run when off, but still decides", () => {
      const off = config({ check_run: "off" });
      expect(decide(open("blocking"), CLEAN, off)).toMatchObject({
        event: "REQUEST_CHANGES",
        conclusion: undefined,
      });
      expect(decide(open(), { ...CLEAN, headMoved: true }, off).conclusion).toBeUndefined();
    });
  });

  // NIC-2364
  describe("gate.fail_on: should_fix", () => {
    const failOn = (gate: Partial<DecisionConfig["gate"]> = {}) =>
      config({ ...gate, fail_on: "should_fix" });
    const ONLY_HOLDS: OpenFinding = { severity: "should_fix", onlyHolds: true };

    it("decides an open should-fix finding as a blocking one, counted at its own severity", () => {
      expect(decide(open("should_fix", "nit"), CLEAN, failOn())).toEqual({
        outcome: "request_changes",
        event: "REQUEST_CHANGES",
        label: "changes-requested",
        conclusion: "failure",
        holds: [],
        counts: { blocking: 0, should_fix: 1, nit: 1 },
      });
    });

    it("gives what a blocking finding gives, whatever else applies", () => {
      const contexts: DecisionContext[] = [
        CLEAN,
        { ...CLEAN, complete: false },
        { ...CLEAN, injectionFlagged: true },
        { ...CLEAN, headMoved: true },
        { ...CLEAN, draft: true },
        { ...CLEAN, fullReviewRequired: true },
        { ...CLEAN, humanApprovalRequired: true },
      ];
      const gates = [
        failOn(),
        failOn({ approve: false }),
        failOn({ check_run: "optional" }),
        failOn({ check_run: "off" }),
      ];
      for (const context of contexts) {
        for (const gate of gates) {
          const { counts } = decide(open("should_fix"), context, gate);
          expect(counts).toEqual({ blocking: 0, should_fix: 1, nit: 0 });
          expect(decide(open("should_fix"), context, gate)).toEqual({
            ...decide(open("blocking"), context, gate),
            counts,
          });
        }
      }
    });

    it("changes nothing without a should-fix finding, or when it's blocking or unset", () => {
      const contexts = [CLEAN, { ...CLEAN, complete: false }, { ...CLEAN, draft: true }];
      for (const context of contexts) {
        for (const findings of [open(), open("nit"), open("blocking", "should_fix")]) {
          expect(decide(findings, context, failOn())).toEqual(decide(findings, context, config()));
        }
        const findings = open("should_fix", "nit");
        expect(decide(findings, context, config({ fail_on: "blocking" }))).toEqual(
          decide(findings, context, config()),
        );
      }
    });

    it("leaves one that only holds approval as it was, unless a should-fix finding is open", () => {
      for (const context of [CLEAN, { ...CLEAN, complete: false }]) {
        expect(decide([ONLY_HOLDS], context, failOn())).toEqual(
          decide(open("should_fix"), context, config()),
        );
      }
      expect(decide([ONLY_HOLDS, ...open("should_fix")], CLEAN, failOn())).toMatchObject({
        conclusion: "failure",
        counts: { should_fix: 2 },
      });
    });
  });

  it("ignores nit_cap: nits never block, however many", () => {
    const many = open(...Array.from({ length: 50 }, () => "nit" as const));
    expect(decide(many, CLEAN, config({ nit_cap: 0 })).event).toBe("APPROVE");
  });

  it("uses the default labels and gate without a config", () => {
    expect(decide(open("blocking"), CLEAN).label).toBe("Requires Changes");
    expect(decide(open("should_fix"), CLEAN)).toMatchObject({
      label: "Ready for Review",
      conclusion: "neutral",
    });
    expect(decide(open(), { ...CLEAN, complete: false }).label).toBe("Ready for Review");
    expect(decide(open(), CLEAN).label).toBe("Approved");
  });
});

describe("countFindings", () => {
  it("counts by severity", () => {
    expect(countFindings(open("nit", "blocking", "nit"))).toEqual({
      blocking: 1,
      should_fix: 0,
      nit: 2,
    });
  });

  it("throws on a severity it doesn't know, so it can't approve by leaving it out", () => {
    const bad = [{ severity: "critical" }] as unknown as OpenFinding[];
    expect(() => countFindings(bad)).toThrow("Unknown finding severity: critical");
    expect(() => decide(bad, CLEAN)).toThrow(TypeError);
  });
});

describe("DEFAULT_DECISION_CONFIG", () => {
  it("is what an empty .lgtmoose.yaml gives", () => {
    expect(DEFAULT_DECISION_CONFIG).toEqual({
      gate: { check_run: "required", approve: true, nit_cap: 10, nits: "inline" },
      labels: { pending: "Ready for Review", changes: "Requires Changes", approved: "Approved" },
    });
  });
});
