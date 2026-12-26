/**
 * Why an open finding can't close yet, and who can unblock it (NIC-1202). The run that last
 * considered a finding records one on it; the PR's summary comment, `lgtmoose findings` (md,
 * text and json) and the dashboard all show it with the words here, so the three can't drift
 * apart. No zod and no Node imports: the dashboard bundles this file for the browser, through
 * `@lgtmoose/core/agent-markdown`.
 */

/** Why an open finding is still open. */
export const BLOCKER_REASONS = [
  /** Raised by the latest review. */
  "new",
  /** Not rechecked: nothing related to it changed in what the latest review looked at. */
  "no_related_change",
  /** Not rechecked: the run's recheck limit was reached first. The next run takes it first. */
  "recheck_limit",
  /** The recheck said it's still there (`recheck`), or the review raised it again (`reraised`). */
  "still_present",
  /** The recheck said it's fixed, but didn't name the changed file that holds the fix. */
  "fix_not_named",
  /** The recheck said it's fixed, but no review read the file that shows it as it is now. */
  "fix_not_reviewed",
  /**
   * The recheck said it's fixed and that counts, but this run couldn't close it: it no longer
   * counted (the PR moved on), or another attempt of the run decided otherwise.
   */
  "fix_not_applied",
  /**
   * In a protected category, and the commit it was raised at isn't in head's history (a
   * force-push or rebase): no change can be dated after it, so no fix closes it.
   */
  "history_gone",
  /** The recheck gave no verdict on it (it failed or timed out). */
  "recheck_failed",
  /** Not rechecked for another reason, in `detail`. */
  "not_rechecked",
  /** Its fix claim can't be checked yet, and why. */
  "claim_unverifiable",
  /** The PR's author declined it or resolved its thread, and it needs someone else's decline. */
  "needs_other_decline",
] as const;

export type BlockerReason = (typeof BLOCKER_REASONS)[number];

/** The details each reason can carry. A reason without a list has none. */
export const BLOCKER_DETAILS: Partial<Record<BlockerReason, readonly string[]>> = {
  still_present: ["recheck", "reraised"],
  fix_not_named: ["protected", "claim", "old_side", "merge_base"],
  fix_not_reviewed: ["skipped", "lockfile"],
  not_rechecked: [
    "nit",
    "old_side",
    "unplaced",
    "reply",
    "spend_cap",
    "review_capped",
    "plan",
    "unreadable",
  ],
  claim_unverifiable: ["history_unread", "merge_base_unread", "commit_not_in_history"],
  needs_other_decline: ["blocking", "protected", "no_write_access"],
};

/** Why a finding is still open: a reason, and for some reasons a detail (`BLOCKER_DETAILS`). */
export interface FindingBlocker {
  reason: BlockerReason;
  detail?: string | undefined;
}

/**
 * What the last recheck that kept a finding open said, and the head it looked at (NIC-2353). A
 * model wrote it after reading the author's code: untrusted. Only the summary shows it, escaped;
 * nothing decides on it, and no prompt gets it.
 */
export interface RecheckReason {
  sha: string;
  text: string;
}

/** Whether `value` is one of `BLOCKER_REASONS`. */
export function isBlockerReason(value: string): value is BlockerReason {
  return (BLOCKER_REASONS as readonly string[]).includes(value);
}

/** A stored reason and detail as a blocker; undefined when there's none, or it isn't one we know. */
export function readBlocker(
  reason: string | null | undefined,
  detail: string | null | undefined,
): FindingBlocker | undefined {
  if (reason === null || reason === undefined || !isBlockerReason(reason)) return undefined;
  return detail === null || detail === undefined ? { reason } : { reason, detail };
}

/** What a blocker says: why the finding is still open, and who can unblock it and how. */
export interface BlockerText {
  why: string;
  unblock: string;
}

/** Marks a finding fixed; `blockerText` adds the organization where it's needed. */
const ACK_FIXED = "lgtmoose findings ack <id> fixed";

const DECLINE =
  "or, if it doesn't apply, decline it with a reason (a blocking or protected one only from a collaborator with write access, and from the pull request's author only when `decline.blocking_by` lists them, never for a protected one or a possible prompt injection)";

const NEXT_REVIEW = `Nobody needs to: the next review checks it again; ${DECLINE}.`;

// The deployment, an organization or the repository may have set it (NIC-2427).
const RAISE_CAP = `Whoever sets the spend cap that was reached: raise it, or wait for the next run under it; ${DECLINE}.`;

/** Each reason's words, and the words for each of its details that say something more. */
const TEXT: Record<
  BlockerReason,
  BlockerText & { details?: Record<string, Partial<BlockerText>> }
> = {
  new: {
    why: "Raised by the latest review.",
    unblock: `Whoever can push: fix it and push, and the next review checks it again; ${DECLINE}.`,
  },
  no_related_change: {
    why: "Not rechecked: nothing related to it changed in the commits the latest review looked at (since the review before it, or on a full review since it was raised).",
    unblock: `Whoever can push: push a fix to its file or a related one (in its folder, or one that imports it or its package), and the next review checks it again; ${DECLINE}.`,
  },
  recheck_limit: {
    why: "Not rechecked: this run's recheck limit was reached before it.",
    unblock: `Nobody needs to: it's checked first on the next review after a push. Once it's marked fixed, a \`review\` comment checks it too; ${DECLINE}.`,
  },
  still_present: {
    why: "The latest check says the problem is still there.",
    unblock: `Whoever can push: fix it in the code and push; ${DECLINE}.`,
    details: {
      recheck: { why: "The recheck says the problem is still there." },
      reraised: { why: "This review raised it again." },
    },
  },
  fix_not_named: {
    why: "The recheck says it's fixed, but didn't name the changed file that holds the fix, which this finding needs to close.",
    unblock: `Whoever can push: put the fix in a file related to it, or change the file that holds it, so the next recheck can name it; ${DECLINE}.`,
    details: {
      protected: {
        why: "The recheck says it's fixed, but didn't name the changed file that holds the fix, which a finding in a protected category (authz, tenant scoping, money, secrets) needs to close.",
      },
      claim: {
        why: "The recheck says it's fixed, but didn't name the changed file that holds the fix, which a finding marked fixed needs to close when its own file didn't change.",
      },
      old_side: {
        why: "The recheck says it's fixed, but didn't name the changed file that holds the fix, which a finding on code the pull request removed needs to close.",
      },
      merge_base: {
        why: "The recheck says it's fixed, but didn't name the changed file that holds the fix, which a finding checked against the merge base (its commit isn't in the pull request's history any more) needs to close.",
      },
    },
  },
  fix_not_reviewed: {
    why: "The recheck says it's fixed, but no review read the file that shows it as it is now (a batch failed or was capped, or the review left it out).",
    unblock: `Whoever can push or comment: push a change to that file, or comment \`review\` to read the files a failed or capped batch left; ${DECLINE}.`,
    details: {
      skipped: {
        why: "The recheck says it's fixed, but its own file is one the review skips (generated, a lockfile or vendored), so the review not raising it again says nothing there.",
        unblock: `Whoever has write access: mark it fixed (the dashboard, or \`${ACK_FIXED}\`); the next recheck closes it once it names the changed file that holds the fix; ${DECLINE}.`,
      },
      lockfile: {
        why: "The recheck says it's fixed, but couldn't be shown the change to the lockfile it names (its diff didn't fit, or couldn't be read), and named no other changed file that holds the fix.",
        unblock:
          "A collaborator with write access (for a blocking one, other than the pull request's author): check the lockfile, then decline it, or resolve its thread.",
      },
    },
  },
  fix_not_applied: {
    why: "The recheck says it's fixed, but this run couldn't close it: the pull request moved on during the run, or another attempt of it decided otherwise.",
    unblock: NEXT_REVIEW,
  },
  history_gone: {
    why: "It's in a protected category, and the commit it was raised at isn't in the pull request's history any more (a force-push or rebase), so no change can be dated after it and no fix closes it.",
    unblock:
      "A collaborator with write access, other than the pull request's author: decline it once the fix is in, or resolve its thread.",
  },
  recheck_failed: {
    why: "The recheck gave no verdict on it this run (it failed or timed out).",
    unblock: NEXT_REVIEW,
  },
  not_rechecked: {
    why: "Not rechecked on this run.",
    unblock: NEXT_REVIEW,
    details: {
      nit: {
        why: "Not rechecked: a nit is checked again only once its line changes.",
        unblock: "Whoever can push: change its line with the fix, or decline it with a reason.",
      },
      old_side: {
        why: "Not rechecked: it's on code the pull request removed, which is checked again only once someone marks it fixed.",
        unblock: `Whoever has write access: once the fix is pushed, mark it fixed (the dashboard, or \`${ACK_FIXED}\`); ${DECLINE}.`,
      },
      unplaced: {
        why: "Not rechecked: its line can't be followed to the pull request's head (its commit is gone), or the pull request no longer changes its file.",
        unblock:
          "A collaborator with write access: decline it, or resolve its thread, if it no longer applies; a later full review raises it again if it does.",
      },
      reply: {
        why: "Not rechecked: a reply in its thread was judged this run instead.",
        unblock: `Whoever replied: read the answer in its thread, then reply again or push a fix; ${DECLINE}.`,
      },
      spend_cap: {
        why: "Not rechecked: a spend cap left this run's recheck out.",
        unblock: RAISE_CAP,
      },
      review_capped: {
        why: "Not rechecked: a spend cap left part of this review unread, so it ran no recheck.",
        unblock: RAISE_CAP,
      },
      plan: {
        why: "Not rechecked: this run's review came out differently from the plan its recheck was made for.",
      },
      unreadable: {
        why: "Not rechecked: the change since it was raised couldn't be read on this run.",
        unblock: `Nobody needs to: the next review tries again; ${DECLINE}.`,
      },
    },
  },
  claim_unverifiable: {
    why: "Its fix claim can't be checked yet.",
    unblock: `Nobody needs to: the next run tries again; ${DECLINE}.`,
    details: {
      history_unread: {
        why: "Its fix claim can't be checked yet: git couldn't say on this run where the commit it was raised at is in the pull request's history.",
        unblock: `Nobody needs to: the next run at this head reads the history again; ${DECLINE}.`,
      },
      merge_base_unread: {
        why: "Its fix claim can't be checked yet: the pull request's merge base, where its diff starts, couldn't be read on this run.",
      },
      commit_not_in_history: {
        why: "Its fix claim can't be checked yet: it's in a protected category (or a possible prompt injection), and the commit it was raised at isn't in the pull request's history any more (a force-push or rebase), so no change can be dated after it.",
        unblock:
          "Whoever can push: push the fix to a file related to it, which is checked as for any finding; or ask a collaborator with write access, other than the pull request's author, to decline it.",
      },
    },
  },
  needs_other_decline: {
    why: "The pull request's author declined it or resolved its thread, but a blocking finding needs a decline from a collaborator with write access other than the author.",
    unblock:
      "Ask a collaborator with write access to decline it, or have a maintainer list the author in `decline.blocking_by` in `.lgtmoose.yaml` on the default branch; or push a fix.",
    details: {
      protected: {
        why: "The pull request's author declined it or resolved its thread, but a finding in a protected category (or a possible prompt injection) needs a decline from a collaborator with write access other than the author.",
        unblock:
          "Ask a collaborator with write access, other than the pull request's author, to decline it; or push a fix.",
      },
      no_write_access: {
        why: "The pull request's author declined it or resolved its thread without write access to the repository.",
        unblock: "Ask a collaborator with write access to decline it; or push a fix.",
      },
    },
  },
};

/**
 * What a suggested `lgtmoose findings ack` command ends with (NIC-2509): ` --org <login>`, the
 * repository's owner, where the deployment has several tenants. With one tenant `org` is left
 * out, as `ack` refuses the option there.
 */
export function orgOption(org: string | undefined): string {
  return org === undefined ? "" : ` --org ${org}`;
}

/**
 * Why a finding is still open, and who can unblock it. A detail this version doesn't know (a
 * newer run's) gets its reason's own words. `org` is as for `orgOption`.
 */
export function blockerText(blocker: FindingBlocker, org?: string): BlockerText {
  const text = TEXT[blocker.reason];
  let detail: Partial<BlockerText> | undefined;
  if (
    blocker.detail !== undefined &&
    text.details !== undefined &&
    Object.hasOwn(text.details, blocker.detail)
  ) {
    detail = text.details[blocker.detail];
  }
  const unblock = detail?.unblock ?? text.unblock;
  return {
    why: detail?.why ?? text.why,
    unblock: unblock.replace(ACK_FIXED, `${ACK_FIXED}${orgOption(org)}`),
  };
}

/** Why and who can unblock it, as one line. */
export function blockerLine(blocker: FindingBlocker): string {
  const { why, unblock } = blockerText(blocker);
  return `${why} ${unblock}`;
}
