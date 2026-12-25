/** What the `workflow-recheck-*.test.ts` files share, on top of the workflow harness. */
import type { Finding } from "@lgtmoose/core";
import { type BatchOutput, runKeys } from "@lgtmoose/pipeline";
import type { WorkflowJob } from "../job.js";
import { post } from "../post.js";
import { prepare, readManifest } from "../prepare.js";
import {
  commit,
  EXECUTION,
  git,
  harness,
  JOB,
  output,
  setHeadSha,
  SETTINGS,
  type Setup,
  tick,
  work,
} from "./workflow-harness.js";

export const exec = (n: number) => `${EXECUTION}-${n}`;

/** A harness whose store can close findings on the recheck's word, and GitHub writes kept. */
export function rechecking(setup: Setup = {}) {
  const h = harness(
    Object.assign(setup, {
      commentIds: true,
      threads: () => [
        { resolved: false, firstCommentId: 1000, id: "PRRT_1" },
        { resolved: false, firstCommentId: 1001, id: "PRRT_2" },
      ],
    }),
  );
  const writes: string[] = [];
  /**
   * What the next replies and resolves do, in order: fail with the error, as GitHub would, or
   * go through for `undefined`. Once the list is empty, every one goes through.
   */
  const fail = { replies: [] as (Error | undefined)[], resolves: [] as (Error | undefined)[] };
  // Our own closes, by finding and commit: one closed already is ours only when it's one.
  const closedBy = new Map<string, string>();
  h.findings.closeFixed = async (id, sha) => {
    const row = h.findings.rows.find((candidate) => candidate.id === id);
    if (row === undefined) return "theirs";
    if (row.status !== "open" && row.status !== "outdated") {
      return row.status === "fixed" && closedBy.get(id) === sha ? "ours" : "theirs";
    }
    Object.assign(row, { status: "fixed", closedAt: tick() });
    closedBy.set(id, sha);
    return "closed";
  };
  const github = h.deps.github.bind(h.deps);
  h.deps.github = async (installationId) => ({
    ...(await github(installationId)),
    conversation: {
      reply: async (_target, root, body) => {
        const error = fail.replies.shift();
        if (error !== undefined) throw error;
        writes.push(`reply ${root}: ${body}`);
      },
      comment: async (_target, body) => {
        writes.push(`comment: ${body}`);
      },
      resolveThread: async (id) => {
        const error = fail.resolves.shift();
        if (error !== undefined) throw error;
        writes.push(`resolve ${id}`);
      },
    },
  });
  return { h, writes, fail };
}

/**
 * Prepares and posts run `n`: review batches find `found`, and the recheck batch (if any)
 * answers with `verdicts`, or writes nothing when they're left out.
 */
export async function run(
  h: ReturnType<typeof harness>,
  n: number,
  found: Finding[] = [],
  verdicts?: NonNullable<BatchOutput["verdicts"]>,
  job: Parameters<typeof prepare>[1] = JOB,
) {
  const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
  const manifest = readManifest(h.objects.get(runKeys(prepared.runId).prepared) ?? "");
  for (const batch of prepared.batches) {
    const key = runKeys(prepared.runId).batchOutput(batch.index);
    if (batch.index !== manifest.recheck?.index) {
      h.objects.set(key, JSON.stringify(output({ index: batch.index, findings: found })));
    } else if (verdicts !== undefined) {
      h.objects.set(
        key,
        JSON.stringify({ version: 1, index: batch.index, verdicts, transcriptKeys: [] }),
      );
    }
  }
  return { prepared, manifest, posted: await post(h.deps, prepared.runId) };
}

/** The fix lands in another file of the same folder: the finding's line is untouched. */
export const fixElsewhere = async () => {
  setHeadSha(
    await commit(
      { "src/checkout.ts": "export const items = (all: Item[]) => [...all, { price: 0 }];\n" },
      "fix in the caller",
    ),
  );
};

/** Links ENG-7 to every run, with the PR's author a member so its ticket is read. */
export function withTicket(h: ReturnType<typeof harness>) {
  const github = h.deps.github.bind(h.deps);
  h.deps.github = async (installationId) => {
    const client = await github(installationId);
    const { reader } = client;
    return {
      ...client,
      reader: {
        ...reader,
        pull: async (target) => ({ ...(await reader.pull(target)), association: "MEMBER" }),
      },
    };
  };
  h.deps.tickets = {
    provider: {
      name: "Linear",
      find: () => [{ key: "ENG-7", source: "title" as const }],
      fetch: async (key) => ({
        key,
        title: "Add the orders table",
        description: "A migration adds the orders table.",
        url: "https://linear.app/acme/issue/ENG-7",
        updatedAt: "2026-11-01T00:00:00.000Z",
        comments: [],
        children: [],
      }),
    },
    maxPerPullRequest: 2,
  };
}

/**
 * The blobs each run's seal gave its checkout, one entry per clone that read blobs, in order:
 * a prepare's last `readBlobs` is the seal's (a post's clone reads none). The harness's clone
 * already holds every PR blob (`reviewDiff` reads them all), so the checkout can't show what
 * the seal added; its blob list can.
 */
export function sealedBlobs(h: ReturnType<typeof harness>): string[][] {
  const sealed: string[][] = [];
  const clone = h.deps.clone.bind(h.deps);
  h.deps.clone = async (options) => {
    const repo = await clone(options);
    let at: number | undefined;
    return {
      ...repo,
      async readBlobs(blobs) {
        at ??= sealed.length;
        sealed[at] = [...blobs];
        return repo.readBlobs(blobs);
      },
    };
  };
  return sealed;
}

/** The blob ids of `revs` (`<commit>:<path>`), as the test's repository has them. */
export async function blobsAt(...revs: string[]): Promise<string[]> {
  return (await git(work, "rev-parse", ...revs)).split("\n");
}

export const claimsOnlyJob: WorkflowJob = {
  ...JOB,
  requested: "review",
  actor: "dev",
  claimsOnly: true,
};

// Off ECS, one of many attempts: a recheck write that fails for now is left to the next.
export const offEcs = (id: string) => ({ attempt: { id, taskArn: undefined, of: 10 } });

export const FULL_REVIEW = { ...JOB, requested: "full_review" as const };
