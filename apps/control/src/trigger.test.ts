import { parseRepoConfig, type RepoConfig } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import { reviewGate, settingsForTarget, trustedActor, waitingCheckRun } from "./trigger.js";

const settings = (review: Record<string, unknown> = {}): RepoConfig["review"] =>
  parseRepoConfig({ review }).review;
const gate = (check_run: "required" | "optional" | "off" = "required") =>
  parseRepoConfig({ gate: { check_run } }).gate;

const push = { kind: "pr_updated" as const, actor: "dev" };
const opened = { kind: "pr_opened" as const, actor: "dev" };
const labelled = (label = "lgtmoose:review", extra: Record<string, unknown> = {}) => ({
  kind: "pr_labeled" as const,
  actor: "dev",
  label,
  ...extra,
});
const withLabel = { labels: ["bug", "LGTMoose:Review"] };
const none = { labels: [] };

describe("reviewGate", () => {
  it("reviews every open and push by default, as before", () => {
    expect(reviewGate(settings(), opened, none, false)).toEqual({ review: true });
    expect(reviewGate(settings(), push, none, true)).toEqual({ review: true });
    // A job queued before NIC-1077 has no kind: reviewed as before.
    expect(reviewGate(settings(), {}, none, true)).toEqual({ review: true });
  });

  it("always runs a review someone asked for", () => {
    for (const trigger of ["auto", "label", "command"]) {
      for (const requested of ["review", "full_review"] as const) {
        expect(
          reviewGate(settings({ trigger, on_push: "manual" }), { ...push, requested }, none, true),
        ).toEqual({ review: true });
      }
    }
  });

  it("runs a review re-queued once the author stored a credential: its run passed the gate", () => {
    const requeued = { ...push, credentialsAdded: true as const };
    for (const review of [
      { trigger: "auto", on_push: "manual" },
      { trigger: "label", label_once: true },
      { trigger: "command" },
      { auto_pause_after: 1 },
    ]) {
      expect(reviewGate(settings(review), requeued, none, true, 5)).toEqual({ review: true });
      // The push it stands in for would have waited.
      expect(reviewGate(settings(review), push, none, true, 5)).toMatchObject({ review: false });
    }
  });

  it("turns away a re-queued label review whose label came off, unless label_once took it", () => {
    const label = settings({ trigger: "label" });
    for (const job of [labelled(), push]) {
      const requeued = { ...job, credentialsAdded: true as const };
      expect(reviewGate(label, requeued, none, true)).toEqual({
        review: false,
        reason: "the label is gone",
        waiting: true,
      });
      expect(reviewGate(label, requeued, withLabel, true)).toEqual({ review: true });
      expect(
        reviewGate(settings({ trigger: "label", label_once: true }), requeued, none, true),
      ).toEqual({ review: true });
    }
  });

  it("always turns away a credentials wait whose label came off while the trigger is that label, even with it back", () => {
    const gone = { kind: "pr_labeled" as const, actor: "dev", labelGone: true as const };
    const waits = { review: false, reason: "the label is gone", waiting: true };
    for (const review of [{ trigger: "label" }, { trigger: "label", trusted_bots: [] }]) {
      expect(reviewGate(settings(review), gone, withLabel, true)).toEqual(waits);
      expect(reviewGate(settings(review), gone, none, true)).toEqual(waits);
    }
    // Re-added by a bot that isn't trusted, past the pause: still only waiting.
    const bot = { ...gone, actor: "some-bot", botActor: true as const };
    expect(
      reviewGate(settings({ trigger: "label", auto_pause_after: 1 }), bot, withLabel, true, 5),
    ).toEqual(waits);
  });

  it("gates a credentials wait whose label came off as a push once the trigger changed, never past a pause", () => {
    const gone = { kind: "pr_labeled" as const, actor: "dev", labelGone: true as const };
    // auto: reviewed, as a push would be.
    expect(reviewGate(settings({ trigger: "auto" }), gone, none, true)).toEqual({ review: true });
    // label_once with the label on: reviewed, and the label comes off.
    expect(
      reviewGate(settings({ trigger: "label", label_once: true }), gone, withLabel, true),
    ).toMatchObject({ review: true, removeLabel: "lgtmoose:review" });
    // ...and without it, waiting for it.
    expect(
      reviewGate(settings({ trigger: "label", label_once: true }), gone, none, true),
    ).toMatchObject({ review: false, waiting: true });
    // command: waits for one.
    expect(reviewGate(settings({ trigger: "command" }), gone, none, true)).toMatchObject({
      review: false,
      waiting: true,
    });
    // Never as a review that passed its gate: on_push, auto_pause_after and a pause hold.
    expect(
      reviewGate(settings({ trigger: "auto", on_push: "manual" }), gone, none, true),
    ).toMatchObject({ review: false });
    expect(reviewGate(settings({ auto_pause_after: 1 }), gone, none, true, 5)).toMatchObject({
      review: false,
    });
    expect(
      reviewGate(settings({ trigger: "auto" }), { ...gone, pausedPr: true as const }, none, true),
    ).toEqual({
      review: false,
      reason: "automatic reviews are paused",
      waiting: true,
      paused: true,
    });
    // A review command it carried runs, as it would on a paused PR, whatever the trigger.
    for (const requested of ["review", "full_review"] as const) {
      for (const review of [{ trigger: "label" }, { trigger: "auto" }, { trigger: "command" }]) {
        expect(
          reviewGate(settings(review), { ...gone, pausedPr: true as const, requested }, none, true),
        ).toEqual({ review: true });
      }
    }
  });

  it("gates a run for replies or explain as a push: the judge didn't ask for a code review", () => {
    for (const requested of ["replies", "explain"] as const) {
      const asked = { kind: "pr_updated" as const, actor: "dev", requested };
      // As before when every push is reviewed.
      expect(reviewGate(settings(), asked, none, true)).toEqual({ review: true });
      // Waits whenever a push would.
      expect(reviewGate(settings({ on_push: "manual" }), asked, none, true)).toMatchObject({
        review: false,
        waiting: true,
      });
      expect(reviewGate(settings({ trigger: "command" }), asked, none, false)).toMatchObject({
        review: false,
        waiting: true,
      });
      expect(reviewGate(settings({ trigger: "label" }), asked, none, true)).toMatchObject({
        review: false,
        waiting: true,
      });
      expect(reviewGate(settings({ trigger: "label" }), asked, withLabel, true)).toEqual({
        review: true,
      });
    }
  });

  it("with trigger: label, reviews only while the PR carries the label (any case)", () => {
    const label = settings({ trigger: "label" });
    expect(reviewGate(label, opened, none, false)).toMatchObject({ review: false, waiting: true });
    expect(reviewGate(label, push, none, true)).toMatchObject({ review: false, waiting: true });
    expect(reviewGate(label, push, withLabel, true)).toEqual({ review: true });
    expect(reviewGate(label, labelled(), withLabel, false)).toEqual({ review: true });
  });

  it("ignores other labels, labels in other modes, and a label already gone", () => {
    const label = settings({ trigger: "label" });
    expect(reviewGate(label, labelled("bug"), withLabel, false)).toMatchObject({
      review: false,
      waiting: false,
    });
    expect(reviewGate(settings(), labelled(), withLabel, false)).toMatchObject({
      review: false,
      waiting: false,
    });
    // Removed again before the run read the PR.
    expect(reviewGate(label, labelled(), { labels: ["bug"] }, false)).toMatchObject({
      review: false,
      waiting: true,
    });
  });

  it("takes a label from a person or a trusted bot, never from another bot", () => {
    const label = settings({ trigger: "label", trusted_bots: ["Claude[bot]"] });
    expect(
      reviewGate(
        label,
        labelled("lgtmoose:review", { actor: "claude[bot]", botActor: true }),
        withLabel,
        false,
      ),
    ).toEqual({ review: true });
    expect(
      reviewGate(
        label,
        labelled("lgtmoose:review", { actor: "renovate[bot]", botActor: true }),
        withLabel,
        false,
      ),
    ).toMatchObject({ review: false, waiting: false });
  });

  it("with trigger: command, waits for every open and push", () => {
    const command = settings({ trigger: "command" });
    expect(reviewGate(command, opened, withLabel, false)).toMatchObject({
      review: false,
      waiting: true,
    });
    expect(reviewGate(command, labelled(), withLabel, false)).toMatchObject({
      review: false,
      waiting: false,
    });
  });

  it("with on_push: manual, reviews once, then only on a trigger", () => {
    const manual = settings({ on_push: "manual" });
    expect(reviewGate(manual, opened, none, false)).toEqual({ review: true });
    expect(reviewGate(manual, push, none, false)).toEqual({ review: true });
    expect(reviewGate(manual, push, none, true)).toMatchObject({ review: false, waiting: true });
    const label = settings({ trigger: "label", on_push: "manual" });
    expect(reviewGate(label, push, withLabel, true)).toMatchObject({ review: false });
    // Adding the label again is the trigger.
    expect(reviewGate(label, labelled(), withLabel, true)).toEqual({ review: true });
  });

  it("with label_once, takes the label off as the review starts", () => {
    const once = settings({ trigger: "label", label_once: true, label: "ready" });
    expect(reviewGate(once, labelled("ready"), { labels: ["ready"] }, false)).toEqual({
      review: true,
      removeLabel: "ready",
    });
    // Not in auto mode, where the label means nothing.
    expect(reviewGate(settings({ label_once: true }), push, withLabel, false)).toEqual({
      review: true,
    });
  });
});

describe("settingsForTarget (review.skip_target_branches)", () => {
  const into = (baseRef: string, review: Record<string, unknown> = {}) =>
    settingsForTarget(
      settings({ skip_target_branches: ["staging", "release/*"], ...review }),
      baseRef,
    );

  it("matches the target by glob, exactly and with its case", () => {
    for (const branch of ["staging", "release/1.2"]) {
      expect(into(branch)).toMatchObject({ trigger: "command", skippedTarget: branch });
    }
    for (const branch of ["main", "Staging", "staging-2", "staging/x", "release", "release/1/x"]) {
      expect(into(branch)).toEqual(settings({ skip_target_branches: ["staging", "release/*"] }));
    }
    expect(settingsForTarget(settings(), "staging")).toEqual(settings());
  });

  it("gates every kind of job into a skipped target as `trigger: command` does", () => {
    const jobs = [
      opened,
      push,
      { ...push, kind: "pr_ready" as const },
      { ...push, pausedPr: true as const },
      { ...push, fullForApproval: true as const },
      labelled(),
      labelled("lgtmoose:review", { labelGone: true }),
      ...(["review", "full_review", "replies", "explain"] as const).map((requested) => ({
        ...push,
        requested,
      })),
      { ...push, kind: "pr_checks" as const, requested: "review" as const },
      { ...push, kind: "pr_checks" as const, fullForApproval: true as const },
    ];
    for (const trigger of ["auto", "label"]) {
      for (const review of [{}, { on_push: "manual" }, { auto_pause_after: 1 }]) {
        for (const reviewed of [true, false]) {
          for (const job of jobs) {
            const command = settings({ ...review, trigger: "command" });
            expect(
              reviewGate(into("staging", { ...review, trigger }), job, withLabel, reviewed, 1),
            ).toEqual(reviewGate(command, job, withLabel, reviewed, 1));
          }
        }
      }
    }
  });

  it("holds an automatic review that waited for CI or credentials on another target", () => {
    for (const job of [
      { ...push, kind: "pr_checks" as const },
      { ...push, credentialsAdded: true as const },
      labelled("lgtmoose:review", { credentialsAdded: true }),
    ]) {
      expect(reviewGate(into("main"), job, withLabel, false)).toEqual({ review: true });
      expect(reviewGate(into("staging"), job, withLabel, false)).toEqual({
        review: false,
        reason: "waiting for a review command",
        waiting: true,
      });
      const asked = { ...job, requested: "review" as const };
      expect(reviewGate(into("staging"), asked, withLabel, false)).toEqual({ review: true });
    }
  });

  it("never passes the check, and names the reason", () => {
    const review = into("staging", { trigger: "label" });
    expect(waitingCheckRun(review, gate(), "moose", false)).toEqual({
      conclusion: "action_required",
      title: "Waiting for a trigger",
      summary:
        "This pull request hasn't been reviewed yet. Pull requests into staging are reviewed only when asked (`review.skip_target_branches`). Comment `@moose review`.",
    });
    expect(waitingCheckRun(review, gate("optional"), "moose", false)?.conclusion).toBe("neutral");
    expect(waitingCheckRun(into("release/a`b"), gate(), "moose", true)?.summary).not.toContain(
      "a`b",
    );
  });
});

describe("trustedActor", () => {
  it("trusts people, and only the listed bots", () => {
    const listed = settings({ trusted_bots: ["claude[bot]"] });
    expect(trustedActor(listed, "dev", undefined)).toBe(true);
    expect(trustedActor(listed, "CLAUDE[bot]", true)).toBe(true);
    expect(trustedActor(listed, "dependabot[bot]", true)).toBe(false);
    expect(trustedActor(listed, undefined, true)).toBe(false);
  });
});

describe("waitingCheckRun", () => {
  it("blocks a required check, so unreviewed code can't merge on it", () => {
    const check = waitingCheckRun(settings({ trigger: "label" }), gate(), "moose", false);
    expect(check).toMatchObject({ conclusion: "action_required", title: "Waiting for a trigger" });
    // Escaped like every config value in Markdown, which leaves a colon alone.
    expect(check?.summary).toContain("Add the lgtmoose:review label");
    expect(check?.summary).toContain("`@moose review`");
  });

  it("is neutral for an optional check, and absent with the check off", () => {
    expect(
      waitingCheckRun(settings({ trigger: "command" }), gate("optional"), undefined, true),
    ).toMatchObject({ conclusion: "neutral" });
    expect(waitingCheckRun(settings(), gate("off"), "moose", true)).toBeUndefined();
  });

  it("says the PR is paused, and how to resume it, when it waits on a pause", () => {
    const check = waitingCheckRun(settings({ trigger: "auto" }), gate(), "moose", true, 0, true);
    expect(check).toMatchObject({
      conclusion: "action_required",
      title: "Automatic reviews are paused",
    });
    // `resume` reviews nothing: it only clears the pause, for the next push.
    expect(check?.summary).toBe(
      "Automatic reviews are paused on this pull request. Comment `@moose review` to review it now. `@moose resume` restarts automatic reviews from the next push.",
    );
    expect(waitingCheckRun(settings(), gate("optional"), undefined, true, 0, true)?.summary).toBe(
      "Automatic reviews are paused on this pull request. Comment the App's `review` command to review it now. The App's `resume` command restarts automatic reviews from the next push.",
    );
    expect(waitingCheckRun(settings(), gate("off"), "moose", true, 0, true)).toBeUndefined();
    // Where a push doesn't review after a reset, no promise about the next push.
    for (const review of [
      { trigger: "command" },
      { trigger: "auto", on_push: "manual" },
      { trigger: "label", on_push: "manual" },
    ]) {
      const summary = waitingCheckRun(settings(review), gate(), "moose", true, 0, true)?.summary;
      expect(summary).toContain("`@moose resume` restarts automatic reviews.");
      expect(summary).not.toContain("next push");
    }
    expect(
      waitingCheckRun(settings({ trigger: "label" }), gate(), "moose", true, 0, true)?.summary,
    ).toContain("`@moose resume` restarts automatic reviews from the next push.");
  });

  it("says the base changed on a paused PR, and names what reviews it (NIC-2373)", () => {
    const waits = (review: Record<string, unknown>, slug?: string) =>
      waitingCheckRun(settings(review), gate(), slug, true, 0, true, false, true);
    expect(waits({}, "moose")).toEqual({
      conclusion: "action_required",
      title: "Base changed while reviews are paused",
      summary:
        "The pull request's base branch changed, and its diff with it, so the last review of this commit no longer covers it. Automatic reviews are paused on this pull request. Comment `@moose full review` to review it now. `@moose resume` restarts automatic reviews, starting with this one.",
    });
    expect(waits({})?.summary).toContain("Comment the App's `full review` command");
    for (const review of [{ trigger: "command" }, { trigger: "label" }, { on_push: "manual" }]) {
      expect(waits(review, "moose")?.summary).toMatch(/restarts automatic reviews\.$/);
    }
    const paused = { ...push, pausedPr: true as const };
    expect(reviewGate(settings(), paused, none, true)).toMatchObject({
      review: false,
      waiting: true,
      paused: true,
    });
    for (const requested of ["review", "full_review"] as const) {
      expect(reviewGate(settings(), { ...paused, requested }, none, true)).toEqual({
        review: true,
      });
    }
  });

  it("names no guessed handle when the App's isn't known (NIC-1119)", () => {
    const check = waitingCheckRun(
      settings({ trigger: "command", auto_pause_after: 1 }),
      gate(),
      undefined,
      true,
      1,
    );
    expect(check?.summary).toContain("Comment the App's `review` command.");
    expect(check?.summary).toContain(
      "Comment the App's `review` command to review it now. The App's `resume` command restarts automatic reviews.",
    );
    expect(check?.summary).not.toContain("@lgtmoose");
  });

  it("pauses a push after the configured number of automatic reviews", () => {
    const limited = settings({ auto_pause_after: 2 });
    expect(reviewGate(limited, push, none, true, 1)).toEqual({ review: true });
    expect(reviewGate(limited, push, none, true, 2)).toMatchObject({
      review: false,
      waiting: true,
      reason: "paused after 2 reviews",
    });
    expect(reviewGate(limited, { ...push, requested: "review" }, none, true, 2)).toEqual({
      review: true,
    });
    expect(reviewGate(limited, { ...push, requested: "full_review" }, none, true, 5)).toEqual({
      review: true,
    });
  });

  it("holds a PR marked ready or reopened as it does a push (NIC-2277, NIC-2340)", () => {
    const limited = settings({ auto_pause_after: 2 });
    const manual = settings({ on_push: "manual" });
    const labelManual = settings({ trigger: "label", on_push: "manual" });
    // A reopened PR is an opened one here.
    for (const job of [{ kind: "pr_ready" as const, actor: "dev" }, opened]) {
      // The first review: nothing is counted, and nothing was reviewed.
      expect(reviewGate(limited, job, none, false, 0)).toEqual({ review: true });
      expect(reviewGate(manual, job, none, false)).toEqual({ review: true });
      expect(reviewGate(labelManual, job, withLabel, false)).toEqual({ review: true });
      // Below the limit.
      expect(reviewGate(limited, job, none, true, 1)).toEqual({ review: true });
      for (const [review, pr] of [
        [limited, none],
        [manual, none],
        [labelManual, withLabel],
      ] as const) {
        const held = reviewGate(review, job, pr, true, 2);
        expect(held).toMatchObject({ review: false, waiting: true });
        expect(held).toEqual(reviewGate(review, push, pr, true, 2));
        // One that carries a review someone asked for, or decides again on a reviewed head.
        expect(reviewGate(review, { ...job, requested: "review" }, pr, true, 2)).toEqual({
          review: true,
        });
      }
    }
  });

  it("says how many automatic reviews ran and how to continue", () => {
    const summary = waitingCheckRun(
      settings({ auto_pause_after: 2 }),
      gate(),
      "moose",
      true,
      2,
    )?.summary;
    expect(summary).toContain("paused after 2");
    // `resume` reviews nothing: it only clears the pause, for the next push.
    expect(summary).toContain(
      "Comment `@moose review` to review it now. `@moose resume` restarts automatic reviews from the next push.",
    );
    expect(summary).not.toContain("to continue");
  });

  it("says when commits since the last review wait", () => {
    expect(
      waitingCheckRun(settings({ on_push: "manual" }), gate(), "moose", true)?.summary,
    ).toContain("since the last review");
  });
});

describe("the repo config", () => {
  it("defaults to today's behaviour", () => {
    expect(settings()).toEqual({
      trigger: "auto",
      on_push: "auto",
      label: "lgtmoose:review",
      label_once: false,
      trusted_bots: [],
      wait_for_checks: "off",
      wait_timeout_minutes: 60,
      full_before_approval_lines: 400,
      related_code: true,
    });
  });

  it("refuses trusted bots that aren't bot logins", () => {
    expect(() => parseRepoConfig({ review: { trusted_bots: ["octocat"] } })).toThrow(/bot logins/);
    expect(() => parseRepoConfig({ review: { trigger: "sometimes" } })).toThrow();
  });
});
