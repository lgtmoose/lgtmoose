import { parseRepoConfigYaml, type RepoConfig } from "@lgtmoose/config";
import type { CheckConclusion } from "@lgtmoose/core";
import type { HeadLeft } from "@lgtmoose/db";
import { runKeys, type PullReader } from "@lgtmoose/pipeline";
import type { Poster, PullRef } from "@lgtmoose/poster";
import { z } from "zod";
import { sameDiff } from "./base-change.js";
import type { ControlDeps, EndedRun, RunStore } from "./ports.js";

/**
 * The LGTMoose check run while a review runs (NIC-1755). Once its trigger and the wait for CI let
 * a run review the head, the run shows its check run in progress there, under its own ID. Writing
 * its decision completes it, and so does the access gate when it writes its check run. Every
 * other way the run ends closes it with `endCheckRun`: turned away, superseded, posting no
 * decision of its own, or failed.
 */

const IN_PROGRESS_TITLE = "Reviewing";
const IN_PROGRESS_SUMMARY =
  "LGTMoose is reviewing this commit. The result shows here when it's done.";

/**
 * How a run ended without writing its decision to its check run. None ends it `skipped`, which
 * passes a required check: not even `superseded`, for a PR whose head moved on, since a force-push
 * can make the commit the PR's head again (NIC-2098).
 */
export type CheckRunEnd =
  "superseded" | "stopped" | "aborted" | "not_reviewed" | "no_decision" | "failed" | "canceled";

const ENDS: Record<CheckRunEnd, { title: string; summary: string; reason: string }> = {
  superseded: {
    title: "Superseded",
    summary:
      "The pull request moved on to another commit before this review finished. If this commit is the pull request's head again and no review starts, a review command starts one.",
    reason: "it was superseded",
  },
  stopped: {
    title: "Stopped",
    summary:
      "The run was stopped before this review finished. A newer run, or a push or a review command, reviews the commit.",
    reason: "it was stopped",
  },
  // Its execution was stopped outside LGTMoose, and the reconciler found it (NIC-2608).
  aborted: {
    title: "Stopped",
    summary:
      "This review was stopped before it finished. To ask for it again, comment `@lgtmoose review` on the pull request, or push a commit.",
    reason: "it was stopped",
  },
  not_reviewed: {
    title: "Not reviewed",
    summary:
      "This run stopped before it reviewed the code, such as at a spend cap. The pull request's comments say why when there's something to do. A push or a review command starts another review.",
    reason: "it was turned away",
  },
  no_decision: {
    title: "No new decision",
    summary: "This run posted no decision of its own for this commit.",
    reason: "it posted no decision of its own",
  },
  failed: {
    title: "Review failed",
    summary:
      "The review run failed before it posted its decision. A push or a review command starts another review.",
    reason: "it failed",
  },
  // A queued review the priority queue dropped before it started (NIC-2090): it never had a run.
  canceled: {
    title: "Removed from priority queue",
    summary:
      "This queued review was canceled before it started. A push or a review command starts another review, unless the repository is turned off in the organization's settings.",
    reason: "it was canceled while queued",
  },
};

/** What a failed run's review was posted with, for its check run (NIC-2106); empty when unknown. */
export type PostedResult = Partial<Record<"title" | "summary", string>> & {
  conclusion?: CheckConclusion;
};

/** For a run that failed with its review out, when what it decided isn't known. */
const POSTED_UNKNOWN = {
  title: "Review result not known",
  summary:
    "The run posted its review, or may have, and then failed before it wrote its result here. The pull request shows the review, if there is one. A push or a `full review` command starts another review.",
};

/** What a run that started its check run saved, for whichever step ends the run. */
const startedSchema = z.object({
  installationId: z.number(),
  owner: z.string(),
  repo: z.string(),
  pull: z.number(),
  headSha: z.string(),
  /** The conclusion for a run that ends without a decision, on a head with no earlier result. */
  standIn: z.enum(["action_required", "neutral"]),
  /** Why the run is about to fail, when it's known: the base's config is invalid (NIC-2112). */
  invalidConfig: z.string().optional(),
  /**
   * The PR's diff changed since the head's earlier result (NIC-2363). `unknown` when the reconciler
   * ends a stopped run (NIC-2608).
   */
  diffChanged: z.union([z.literal(true), z.literal("unknown")]).optional(),
});

/**
 * Shows the run's check run in progress on the head, unless `gate.check_run` is `off`. Saved
 * first, so a run that dies after starting it can still be closed. Best effort: a failure is
 * logged and the review goes on.
 *
 * A requested review of a draft takes the PR's head at each attempt of its prepare step, so an
 * earlier attempt may have started one on another commit: that one is closed first, as a superseded
 * run's (NIC-2454), since only the last one saved is closed when the run ends. An earlier attempt
 * still running once a later one has moved on starts and closes nothing.
 */
export async function startCheckRun(
  deps: ControlDeps,
  github: Pick<Awaited<ReturnType<ControlDeps["github"]>>, "poster">,
  runId: string,
  installationId: number,
  pull: PullRef,
  headSha: string,
  gate: Pick<RepoConfig["gate"], "check_run">,
  invalidConfig?: string,
  diffChanged = false,
): Promise<void> {
  if (gate.check_run === "off") return;
  // As a wait's check run: a required check mustn't pass on code nobody reviewed.
  const standIn = gate.check_run === "required" ? "action_required" : "neutral";
  const started: z.infer<typeof startedSchema> = {
    installationId,
    owner: pull.owner,
    repo: pull.repo,
    pull: pull.pull,
    headSha,
    standIn,
    ...(invalidConfig === undefined ? {} : { invalidConfig }),
    ...(diffChanged ? { diffChanged: true } : {}),
  };
  try {
    const key = runKeys(runId).checkRun;
    const saved = await deps.store.getText(key);
    if (saved !== undefined && startedSchema.parse(JSON.parse(saved)).headSha !== headSha) {
      // The run's row has the head its latest attempt reviews (`startRun`).
      if ((await deps.runs.getRun(runId))?.headSha !== headSha) {
        deps.log("check run not started: a later attempt reviews another commit", { runId });
        return;
      }
      await endCheckRun(deps, { runId }, "superseded", undefined, false, true);
    }
    await deps.store.putText(key, JSON.stringify(started));
    await github.poster(runId, pull).startCheckRun(pull, {
      headSha,
      externalId: runId,
      title: IN_PROGRESS_TITLE,
      summary: IN_PROGRESS_SUMMARY,
    });
  } catch (error) {
    deps.log("check run not started", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Notes that the run compared the PR's diff with the one its head's earlier result is for, and
 * that they're the same (NIC-2363): `endCheckRun` may show that result again. Names the head, since
 * it may not be the one the run was queued for, nor a retry's (NIC-2471). Best effort.
 */
export async function noteSameDiff(
  deps: ControlDeps,
  runId: string,
  headSha: string,
): Promise<void> {
  try {
    await deps.store.putText(runKeys(runId).sameDiff, headSha);
  } catch (error) {
    deps.log("compared diff not noted", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What `gate.check_run` says at the PR's base, for a run that never started its own check run:
 * the PR's own changes can't alter it. `required` when it can't be read.
 */
export async function checkRunGate(
  reader: Pick<PullReader, "pull" | "fileAt"> | undefined,
  target: PullRef,
): Promise<RepoConfig["gate"]["check_run"]> {
  if (reader?.fileAt === undefined) return "required";
  try {
    const pull = { owner: target.owner, repo: target.repo, number: target.pull };
    const { baseSha } = await reader.pull(pull);
    const text = await reader.fileAt(pull, baseSha, ".lgtmoose.yaml");
    return parseRepoConfigYaml(text).gate.check_run;
  } catch {
    return "required";
  }
}

/**
 * Whether the queue's check run may show an earlier result that passes, when the run that closes it
 * never started its own (NIC-2363). It may once the run noted that the diff is the same
 * at `headSha` (`noteSameDiff`). It isn't known (`unknown`) when a run ended before that: a later
 * one that compares may show the pass. A base change's (`baseChanged`) keeps the pass back from later closes
 * too. A canceled entry never ran: it goes by its own job.
 */
async function uncompared(
  store: Pick<ControlDeps["store"], "getText">,
  ended: EndedRun,
  end: CheckRunEnd,
  headSha: string,
  baseChanged: boolean,
): Promise<true | "unknown" | undefined> {
  if (end === "canceled") return baseChanged ? "unknown" : undefined;
  const noted =
    "runId" in ended
      ? await store.getText(runKeys(ended.runId).sameDiff).catch(() => undefined)
      : undefined;
  if (noted === headSha) return undefined;
  return baseChanged ? true : "unknown";
}

type EndDeps = Pick<ControlDeps, "log"> & {
  store: Pick<ControlDeps["store"], "getText">;
  runs: Pick<RunStore, "headLeftByQueue"> &
    Partial<Pick<RunStore, "getRun" | "headReview" | "decidedSince" | "decisionStale">>;
  github(installationId: number): Promise<{
    reader?: Pick<PullReader, "pull" | "fileAt" | "mergeBase">;
    poster(runId: string, pull: PullRef): Pick<Poster, "closeCheckRun">;
  }>;
};

/**
 * The head's last posted review, when its decision still stands (NIC-2392): the commit is the PR's
 * head, the PR's diff is the one it read, no later run there decided or may have (`decidedSince`),
 * and nothing it counted changed since (`decisionStale`). The poster shows its result only if its
 * check run is also the newest one with a result, and passes. A read that fails says no.
 */
async function standingReview(
  deps: EndDeps,
  reader: Pick<PullReader, "pull" | "mergeBase"> | undefined,
  runId: string,
  pull: PullRef,
  headSha: string,
): Promise<string | undefined> {
  const { runs } = deps;
  if (reader === undefined || runs.decidedSince === undefined) return undefined;
  try {
    const run = await runs.getRun?.(runId);
    if (run === undefined) return undefined;
    const review = await runs.headReview?.(run.pullRequestId, headSha);
    if (review === undefined) return undefined;
    const target = { owner: pull.owner, repo: pull.repo, number: pull.pull };
    const pr = await reader.pull(target);
    if (pr.headSha !== headSha || !(await sameDiff(deps, reader, target, review, pr))) {
      return undefined;
    }
    if (
      (await runs.decidedSince(run.pullRequestId, headSha, review.runId, runId)) ||
      (await runs.decisionStale?.(run.pullRequestId, headSha, false)) === true
    ) {
      return undefined;
    }
    return review.runId;
  } catch (error) {
    deps.log("newer review not read: its approval isn't shown", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** For the queue's check run in a repo that turned the check run off: its reviews may be done. */
const CHECK_OFF = {
  title: "Check run off",
  summary:
    "This repository turned the LGTMoose check run off (`gate.check_run: off`), so this one gives no result. The review, if there is one, is on the pull request.",
  note: "This repository turned the LGTMoose check run off (`gate.check_run: off`) since. This is the commit's earlier result.",
};

/**
 * Completes the run's check run if it's still in progress: for a run that ends any way but by
 * writing its decision. It shows the head's earlier result again when there is one (see
 * `Poster.closeCheckRun`); otherwise a result that doesn't pass a required check, whether or not
 * the PR's head moved on. A passing result isn't shown again once the PR's diff changed since with
 * its base (NIC-2363), nor may it be on the queue's check run (`uncompared`), unless it's a newer
 * review's of the diff as it is now (`standingReview`). A failed run whose review is out
 * (`posted`), stopped or not, never shows the earlier result: its own, or one that doesn't pass
 * when its own isn't known (NIC-2106), unless a newer run has decided the head since: then that
 * run's (NIC-2108). The queue's check run, when
 * no run took it over, is closed with it once no other review of the head is queued or running
 * (NIC-1758): so call this after the run's status says it ended. That goes for the queue's on an
 * older commit too, when a draft's run started its own on a newer one than it was queued for: the
 * author pushed while it waited, or before a retry (NIC-2471). It's closed as superseded.
 * `baseChanged`: the diff changed after the run compared it, so no earlier pass is shown.
 * `goesOn`: the run reviews another commit now, and may come back to this one, with a new check
 * run. Nothing for a run with neither.
 * Best effort: a failure is logged, never thrown, so it can't fail the step that ends the run. Says
 * whether it went through, for a caller that tries again.
 */
export async function endCheckRun(
  deps: EndDeps,
  ended: EndedRun,
  end: CheckRunEnd,
  posted?: PostedResult,
  baseChanged = false,
  goesOn = false,
): Promise<boolean> {
  const runId = "runId" in ended ? ended.runId : ended.executionArn;
  try {
    // Unread, the run's own check run is still closed.
    const left = await deps.runs.headLeftByQueue?.(ended).catch(() => undefined);
    const text = "runId" in ended ? await deps.store.getText(runKeys(runId).checkRun) : undefined;
    if (text === undefined && left === undefined) return true;
    if (
      text !== undefined &&
      left !== undefined &&
      startedSchema.parse(JSON.parse(text)).headSha !== left.headSha
    ) {
      const own = await closeOn(deps, ended, end, text, undefined, posted, baseChanged, goesOn);
      // A run that goes on may come back to the queue's commit, and take its check run over then.
      if (goesOn) return own;
      const queues = closeOn(deps, ended, "superseded", undefined, left, undefined, baseChanged);
      return (await queues) && own;
    }
    return await closeOn(deps, ended, end, text, left, posted, baseChanged, goesOn);
  } catch (error) {
    notClosed(deps, runId, end, error);
    return false;
  }
}

/** Closes the check runs of one commit: the run's own (`text`), the queue's (`left`), or both. */
async function closeOn(
  deps: EndDeps,
  ended: EndedRun,
  end: CheckRunEnd,
  text: string | undefined,
  left: HeadLeft | undefined,
  posted?: PostedResult,
  baseChanged = false,
  goesOn = false,
): Promise<boolean> {
  const runId = "runId" in ended ? ended.runId : ended.executionArn;
  try {
    const [owner, repo] = left?.repo.split("/") ?? [];
    const started = startedSchema.parse(
      // Not started: `checkRunGate` says below whether it may be neutral.
      text === undefined ? { ...left, owner, repo, standIn: "action_required" } : JSON.parse(text),
    );
    let diffChanged: true | "unknown" | undefined = started.diffChanged;
    if (baseChanged) diffChanged = true;
    else if (text === undefined) {
      diffChanged = await uncompared(
        deps.store,
        ended,
        end,
        started.headSha,
        left?.baseChanged === true,
      );
    }
    const pull = { owner: started.owner, repo: started.repo, pull: started.pull };
    const github = await deps.github(started.installationId);
    const { title, summary, reason } =
      end === "failed" && started.invalidConfig !== undefined
        ? {
            title: "Review failed: invalid config",
            summary: started.invalidConfig,
            reason: "the config on the base branch is invalid",
          }
        : ENDS[end];
    const gate = text === undefined ? await checkRunGate(github.reader, pull) : undefined;
    const conclusion: CheckConclusion =
      gate === undefined || gate === "required" ? started.standIn : "neutral";
    // Not for a run whose own review is out: it shows its own result, as before.
    const newerApproval =
      diffChanged === undefined || text === undefined || posted !== undefined
        ? undefined
        : await standingReview(deps, github.reader, runId, pull, started.headSha);
    await github.poster(runId, pull).closeCheckRun(pull, {
      headSha: started.headSha,
      externalId: "runId" in ended ? runId : undefined,
      conclusion,
      title,
      summary,
      note: `A later run on this commit ended without a new decision: ${reason}. This is the commit's earlier result.`,
      ...(gate === "off" ? CHECK_OFF : {}),
      // Only for a run that started its check run: `gate.check_run` was on for it.
      ...(posted === undefined || text === undefined
        ? {}
        : {
            ...(posted.conclusion === undefined ? POSTED_UNKNOWN : posted),
            posted: true,
            note: "A newer run on this commit decided after this run posted its review. This is the newer run's result.",
          }),
      ...(diffChanged === undefined ? {} : { diffChanged }),
      ...(newerApproval === undefined ? {} : { newerApproval }),
      queued: left !== undefined,
      ...(goesOn ? { freeId: true } : {}),
    });
    return true;
  } catch (error) {
    notClosed(deps, runId, end, error);
    return false;
  }
}

function notClosed(
  deps: Pick<ControlDeps, "log">,
  runId: string,
  end: CheckRunEnd,
  error: unknown,
): void {
  deps.log("check run not closed", {
    runId,
    end,
    error: error instanceof Error ? error.message : String(error),
  });
}
