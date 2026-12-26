import { matchesGlob } from "node:path";
import type { RepoConfig } from "@lgtmoose/config";
import type { CheckConclusion } from "@lgtmoose/core";
import { midLine } from "@lgtmoose/summary";
import type { WorkflowJob } from "./job.js";

/**
 * Review triggers (NIC-1077): whether a run reviews the PR, from the repo's `review` config at
 * the base commit (a PR can't change its own trigger) and the PR's labels as GitHub has them now.
 * Decided in the prepare step before the clone, so a run that doesn't review spends no model time
 * and reads no code.
 *
 * - A person's `review` or `full review` always runs: someone asked. (The conversation handler
 *   already checked who may ask.) A run for replies or `explain` is gated like a push; when that
 *   waits, it judges and explains without reviewing the code.
 * - A label added (`pr_labeled`) starts a review only when it's `review.label`, the trigger is
 *   `label`, and a person added it or a bot in `review.trusted_bots` did. Anything else is
 *   ignored: nothing is posted.
 * - An open, ready or push run follows `review.trigger`: `auto` reviews, `label` reviews while
 *   the PR carries the label, `command` never does. After the PR's first review,
 *   `review.on_push: manual` waits for the label (added again) or a command, and past
 *   `review.auto_pause_after` all three wait for a command.
 * - On a target branch `review.skip_target_branches` matches, the trigger is `command`
 *   (`settingsForTarget`).
 * - A run that waits says so in the check run, so people know how to start a review.
 */

export type ReviewSettings = RepoConfig["review"];

/** The settings for one pull request: `skippedTarget` is its target when that's skipped. */
export type TargetSettings = ReviewSettings & { skippedTarget?: string };

/**
 * The `review` settings for a PR into `baseRef`: into a branch `skip_target_branches` matches, as
 * with `trigger: command`. By the PR's own target, never its source, whose name the author picks,
 * nor its stack's base: a PR in the middle of a stack holds changes nobody reviewed yet.
 */
export function settingsForTarget(settings: ReviewSettings, baseRef: string): TargetSettings {
  const skipped = settings.skip_target_branches?.some((glob) => matchesGlob(baseRef, glob));
  return skipped === true ? { ...settings, trigger: "command", skippedTarget: baseRef } : settings;
}

export type GateDecision =
  | { review: true; removeLabel?: string }
  /** `paused`: waiting because automatic reviews are paused on the PR (`@<bot> pause`). */
  | { review: false; reason: string; waiting: boolean; paused?: true };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether `actor` may start a review here: a person, or one of the repo's trusted bots. */
export function trustedActor(
  settings: Pick<ReviewSettings, "trusted_bots">,
  actor: string | undefined,
  botActor: boolean | undefined,
): boolean {
  if (botActor !== true) return true;
  return actor !== undefined && settings.trusted_bots.some((bot) => same(bot, actor));
}

export function reviewGate(
  settings: TargetSettings,
  job: Pick<
    WorkflowJob,
    | "kind"
    | "requested"
    | "label"
    | "actor"
    | "botActor"
    | "credentialsAdded"
    | "fullForApproval"
    | "labelGone"
    | "pausedPr"
  >,
  pr: { labels: readonly string[] },
  reviewedBefore: boolean,
  /** Succeeded automatic reviews since the last `resume` or requested review. */
  automaticReviews = 0,
): GateDecision {
  // A review someone asked for runs, also one a credentials wait whose label came off carried:
  // as it would on a paused PR.
  if (job.requested === "review" || job.requested === "full_review") return { review: true };
  // A credentials wait whose label came off: while the trigger is still a label that stays on,
  // it only says so, never reviews, even if the label is back (that's a label run of its own,
  // gated as any). Once the repo's trigger has changed (`auto`, `command`, `label_once`), it's
  // gated as the push it stands for, by whoever's job was turned away: never as a review that
  // passed its gate, so `on_push`, `auto_pause_after` and a pause still hold.
  if (job.labelGone === true) {
    if (settings.trigger === "label" && !settings.label_once) {
      return { review: false, reason: "the label is gone", waiting: true };
    }
    // On a paused PR (as the prepare step read it): waits for a `review` command, and its check
    // run says so in place of the one asking for credentials.
    if (job.pausedPr === true) {
      return { review: false, reason: "automatic reviews are paused", waiting: true, paused: true };
    }
    const push = {
      kind: "pr_updated" as const,
      ...(job.actor === undefined ? {} : { actor: job.actor }),
      ...(job.botActor === undefined ? {} : { botActor: job.botActor }),
    };
    return reviewGate(settings, push, pr, reviewedBefore, automaticReviews);
  }
  const labelled = pr.labels.some((name) => same(name, settings.label));
  // The diff changed with the PR's base while automatic reviews are paused (NIC-2373).
  if (job.pausedPr === true) {
    return { review: false, reason: "automatic reviews are paused", waiting: true, paused: true };
  }
  // A review nobody asked for that passed its gate on another target, before the PR's base changed
  // to a skipped one, and then waited for CI or credentials: it waits for a command here.
  if (
    settings.skippedTarget !== undefined &&
    (job.kind === "pr_checks" || job.credentialsAdded === true) &&
    job.fullForApproval !== true
  ) {
    return { review: false, reason: "waiting for a review command", waiting: true };
  }
  // Re-queued for a run the access gate turned away once the author stored a credential: that
  // run passed this gate already, so the review goes on. Under `trigger: label`, only while the
  // PR still carries the label: someone may have taken it off since. Unless `label_once`, which
  // took it off when that run passed. A full review the approval gate waits for (NIC-1659) is
  // the same: the run held for it passed this gate on this head.
  if (job.credentialsAdded === true || job.fullForApproval === true) {
    if (settings.trigger === "label" && !settings.label_once && !labelled) {
      return { review: false, reason: "the label is gone", waiting: true };
    }
    return { review: true };
  }
  // A run for replies or an `explain` isn't anyone asking for a code review: the reply judge and
  // the explainer queue it. It's gated as a push would be; when that waits, the run only judges
  // and explains (`conversationOnly` in the prepare step).
  if (job.requested !== undefined) {
    const push = {
      kind: "pr_updated" as const,
      ...(job.actor === undefined ? {} : { actor: job.actor }),
      ...(job.botActor === undefined ? {} : { botActor: job.botActor }),
    };
    return reviewGate(settings, push, pr, reviewedBefore, automaticReviews);
  }
  const removeLabel =
    settings.label_once && settings.trigger === "label" ? settings.label : undefined;
  const pass = (): GateDecision =>
    removeLabel === undefined ? { review: true } : { review: true, removeLabel };

  // A check finished on a head whose review waits for CI (NIC-1078): the dispatcher starts this
  // only for the head the PR waits on, and a PR waits only once its trigger said the review may
  // start. Only a review label can have come off since.
  if (job.kind === "pr_checks") {
    if (settings.trigger === "label" && !labelled) {
      return { review: false, reason: "the label is gone", waiting: true };
    }
    return pass();
  }

  if (job.kind === "pr_labeled") {
    if (settings.trigger !== "label") {
      return { review: false, reason: "labels don't start reviews here", waiting: false };
    }
    if (job.label === undefined || !same(job.label, settings.label)) {
      return { review: false, reason: "not the review label", waiting: false };
    }
    if (!trustedActor(settings, job.actor, job.botActor)) {
      return { review: false, reason: "added by a bot that isn't trusted", waiting: false };
    }
    // Read again now: the label may have come off since the event.
    if (!labelled) return { review: false, reason: "the label is gone", waiting: true };
    return pass();
  }

  // A push or open by a bot in the deployment's `autoReviewBots` counts like anyone's; any other
  // bot's never got here.
  // Marking ready and reopening (`pr_opened`, as a new PR is) are held as a push is, or one made
  // while the PR was a draft or closed would get past both limits (NIC-2277, NIC-2340). A PR's
  // first review isn't: nothing is counted and nothing was reviewed before it.
  const held = job.kind === "pr_updated" || job.kind === "pr_ready" || job.kind === "pr_opened";
  const pausedAfter =
    held &&
    settings.auto_pause_after !== undefined &&
    automaticReviews >= settings.auto_pause_after;
  if (pausedAfter) {
    return {
      review: false,
      reason: `paused after ${settings.auto_pause_after} reviews`,
      waiting: true,
    };
  }
  const manualAgain = settings.on_push === "manual" && reviewedBefore && held;
  switch (settings.trigger) {
    case "auto":
      return manualAgain
        ? { review: false, reason: "new commits wait for a trigger", waiting: true }
        : { review: true };
    case "label":
      if (!labelled)
        return { review: false, reason: "waiting for the review label", waiting: true };
      return manualAgain
        ? { review: false, reason: "new commits wait for a trigger", waiting: true }
        : pass();
    case "command":
      return { review: false, reason: "waiting for a review command", waiting: true };
  }
}

/** The check run a waiting PR gets: how to start its review. */
export function waitingCheckRun(
  settings: TargetSettings,
  gate: RepoConfig["gate"],
  slug: string | undefined,
  reviewedBefore: boolean,
  /** Succeeded automatic reviews since the last reset, for the pause message. */
  automaticReviews = 0,
  /** Automatic reviews are paused on the PR (`@<bot> pause`): the check run says that instead. */
  prPaused = false,
  /** Whether adding the review label starts a review: not on a reviewed commit (NIC-2363). */
  labelStarts = true,
  /** With `prPaused`: it waits because the diff changed with the PR's base (NIC-2373). */
  baseChanged = false,
): { conclusion: CheckConclusion; title: string; summary: string } | undefined {
  if (gate.check_run === "off") return undefined;
  // The handle that works here (NIC-1119); without one, name the command, not a guessed handle.
  const command = slug === undefined ? "the App's `review` command" : `\`@${slug} review\``;
  // A required check mustn't pass on code nobody reviewed: action_required keeps the PR from
  // merging until it is. An optional one is neutral.
  const conclusion = gate.check_run === "required" ? "action_required" : "neutral";
  const resume = slug === undefined ? "The App's `resume` command" : `\`@${slug} resume\``;
  // Only where a push reviews once the pause is gone does `resume` mean the next push is reviewed.
  const pushReviews = settings.trigger !== "command" && settings.on_push !== "manual";
  const restarts = `${resume} restarts automatic reviews${pushReviews ? " from the next push" : ""}.`;
  if (prPaused && baseChanged) {
    // Not `review`: it finds nothing to do when the reviewed base isn't known, or when the diff
    // was only taken as changed.
    const full =
      slug === undefined ? "the App's `full review` command" : `\`@${slug} full review\``;
    const reviews = settings.trigger === "auto" && settings.on_push !== "manual";
    return {
      conclusion,
      title: "Base changed while reviews are paused",
      summary: `The pull request's base branch changed, and its diff with it, so the last review of this commit no longer covers it. Automatic reviews are paused on this pull request. Comment ${full} to review it now. ${resume} restarts automatic reviews${reviews ? ", starting with this one" : ""}.`,
    };
  }
  if (prPaused) {
    return {
      conclusion,
      title: "Automatic reviews are paused",
      summary: `Automatic reviews are paused on this pull request. Comment ${command} to review it now. ${restarts}`,
    };
  }
  const ways =
    settings.trigger === "label" && labelStarts
      ? `Add the ${midLine(settings.label)} label, or comment ${command}.`
      : `Comment ${command}.`;
  const what = reviewedBefore
    ? "The commits since the last review haven't been reviewed."
    : "This pull request hasn't been reviewed yet.";
  const why =
    settings.skippedTarget === undefined
      ? "This repository reviews pull requests when asked."
      : `Pull requests into ${midLine(settings.skippedTarget)} are reviewed only when asked (\`review.skip_target_branches\`).`;
  const paused =
    settings.auto_pause_after !== undefined && automaticReviews >= settings.auto_pause_after
      ? ` Automatic reviews are paused after ${automaticReviews}. Comment ${command} to review it now. ${restarts}`
      : "";
  return {
    conclusion,
    title: "Waiting for a trigger",
    summary: `${what} ${why} ${ways}${paused}`,
  };
}
