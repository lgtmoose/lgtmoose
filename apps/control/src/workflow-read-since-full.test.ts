/** An earlier full review that still counts though the PR changed since (NIC-2610). */
import type { FullBeforeApproval } from "@lgtmoose/config";
import type { Finding } from "@lgtmoose/core";
import { runKeys } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import type { WorkflowJob } from "./job.js";
import { post } from "./post.js";
import { prepare, readManifest } from "./prepare.js";
import { readSinceNotice, shownWhole, SINCE_FULL_LIMITS, stillCounts } from "./read-since-full.js";
import {
  baseSha,
  commit,
  finding,
  git,
  type harness,
  headSha,
  JOB,
  output,
  setBaseSha,
  setHeadSha,
  SETTINGS,
  shadowRecords,
  tick,
  useRepository,
  WALKTHROUGH_OFF,
  work,
  type Setup,
} from "./testing/workflow-harness.js";
import { exec, rechecking } from "./testing/workflow-recheck.js";

useRepository();

type Harness = ReturnType<typeof harness>;

/** At least `review.full_before_approval_lines` (400). */
const LARGE = 500;
const REST: WorkflowJob = {
  ...JOB,
  requested: "full_review",
  actor: "dev",
  restOnly: true,
};
const FULL_REVIEW: WorkflowJob = { ...JOB, requested: "full_review", actor: "dev" };
const DECIDE: WorkflowJob = {
  ...JOB,
  requested: "review",
  actor: "dev",
  claimsOnly: true,
  verifySettled: true,
};
const WAITS = ["full_review_required"];

const PARTS = ["alpha", "bravo", "charlie", "delta"] as const;
type Part = (typeof PARTS)[number];
const pathOf = (part: Part) => `src/${part}/${part}Work.ts`;
/** A function of its own per part; `line` is one of its lines, which no other part uses. */
const partText = (part: Part, line = 0, change = "") =>
  [
    `export function ${part}Work(input: number): number {`,
    "  let result = input;",
    ...Array.from({ length: 20 }, (_, n) =>
      n === line && change !== "" ? change : `  result += ${n} * ${part.length};`,
    ),
    "  return result;",
    "}",
    "",
  ].join("\n");
const edit = (part: Part, line = 5, change = "  result -= 1;") => ({
  [pathOf(part)]: partText(part, line, change),
});
const push = async (files: Record<string, string>) => setHeadSha(await commit(files, "a push"));

interface Step {
  job?: WorkflowJob;
  found?: Finding[];
  /** The batches of these files give no output. */
  missed?: string[];
  /** The recheck says the earlier finding is fixed. */
  fixed?: true;
  /** Happens after prepare and the reviews, before post. */
  between?: (runId: string) => Promise<void> | void;
}

async function step(
  h: Harness,
  n: number,
  { job = JOB, found = [], missed = [], fixed, between }: Step = {},
) {
  const prepared = await prepare(h.deps, job, exec(n), SETTINGS);
  const text = h.objects.get(runKeys(prepared.runId).prepared) ?? "";
  const manifest = readManifest(text);
  const { jobs } = manifest.review;
  for (const { index } of prepared.batches) {
    const files = jobs.find((batch) => batch.index === index)?.files ?? [];
    if (files.some((file) => missed.includes(file))) continue;
    if (index === manifest.recheck?.index) {
      const reason = "src/bravo/helper.ts line 1 handles it.";
      const verdicts = fixed === true ? [{ id: "F1", confirmed: false, reason }] : [];
      const answer = { version: 1, index, verdicts, transcriptKeys: [] };
      h.objects.set(runKeys(prepared.runId).batchOutput(index), JSON.stringify(answer));
      continue;
    }
    const answer = output({ index, findings: found.filter((entry) => files.includes(entry.path)) });
    h.objects.set(runKeys(prepared.runId).batchOutput(index), JSON.stringify(answer));
  }
  await between?.(prepared.runId);
  const posted = await post(h.deps, prepared.runId);
  return {
    runId: prepared.runId,
    text,
    manifest,
    posted,
    holds: h.runs.runs.get(prepared.runId)?.result?.decision?.holds,
  };
}

const summary = (h: Harness) => String(shadowRecords(h.objects, "summary-comment").at(-1)?.body);

/** A large PR of all parts, and `extra`, whose first review, a full one, approved its head. */
async function reviewed(
  setup: Setup = {},
  extra: Record<string, string> = {},
  policy: FullBeforeApproval | null = "after_large_changes",
) {
  await push({
    ...Object.fromEntries(PARTS.map((part) => [pathOf(part), partText(part)])),
    ...extra,
  });
  const { h } = rechecking(Object.assign(setup, { changedLines: LARGE }));
  h.deps.shadow = false;
  if (policy !== null) h.deps.fullBeforeApproval = policy;
  const first = await step(h, 1);
  expect(first.posted).toMatchObject({ event: "APPROVE", complete: true });
  return { h, first, full: headSha };
}

/** Commits to the base branch, then brings that into the PR's. */
async function updateBranch(files: Record<string, string>, how = ["merge", "--no-edit"]) {
  await git(work, "checkout", "--quiet", "main");
  setBaseSha(await commit(files, "on the base"));
  await git(work, "checkout", "--quiet", "feature");
  await git(work, ...how, "--quiet", "main");
  setHeadSha(await git(work, "rev-parse", "HEAD"));
  await git(work, "push", "--quiet", "--force", "--all", "origin");
}

/** Why prepare asked for a full review. */
const reasons = (h: Harness) =>
  h.logFields.flatMap((fields) =>
    typeof fields.reason === "string" && !fields.reason.startsWith("the PR's change")
      ? [fields.reason]
      : [],
  );

const approves = { posted: { event: "APPROVE", complete: true }, holds: [] };
const waits = { posted: { event: "COMMENT" }, holds: WAITS };

describe("a push after a full review, with after_large_changes", { timeout: 120_000 }, () => {
  it("approves when little changed and nothing else uses it, and says what was read", async () => {
    const { h, first, full } = await reviewed();
    await push(edit("alpha"));
    const next = await step(h, 2);
    expect(next.manifest.review.kind).toBe("incremental");
    expect(next.manifest.fullReviewOf).toBeUndefined();
    expect(next.manifest.readSince).toEqual({
      full: { runId: first.runId, headSha: full },
      due: [],
      newest: first.runId,
      closed: [],
      read: 1,
      files: 5,
    });
    expect(next).toMatchObject(approves);
    expect(summary(h)).toContain(
      `The full review of ${full.slice(0, 7)} still counts: little changed since`,
    );
    expect(summary(h)).toContain(
      "This isn't another full review: later reviews read 1 of the pull request's 5 reviewed files, each one's whole diff with a focus on its newest lines._",
    );
    // The next push is compared with the full review too, and with what each file was read at.
    await push(edit("bravo"));
    const third = await step(h, 3);
    expect(third).toMatchObject(approves);
    expect(third.manifest.readSince).toMatchObject({
      full: { runId: first.runId },
      newest: next.runId,
      read: 2,
    });
    // A decision made again reads nothing, and goes by what those runs read.
    const decided = await step(h, 4, { job: DECIDE });
    expect(decided.posted).toMatchObject({ event: "APPROVE" });
    expect(decided.manifest.readSince).toMatchObject({ newest: third.runId, read: 2 });
  });

  it("goes by the repository's own setting before the deployment's", async () => {
    await git(work, "checkout", "--quiet", "main");
    const yaml = (value: string) => `${WALKTHROUGH_OFF}review:\n  full_before_approval: ${value}\n`;
    setBaseSha(await commit({ ".lgtmoose.yaml": yaml("always") }, "config"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    const { h } = await reviewed();
    await push(edit("alpha"));
    expect(await step(h, 2)).toMatchObject(waits);
    // The setting changes no review, so the full review from before it changed counts.
    await updateBranch({ ".lgtmoose.yaml": yaml("after_large_changes") });
    expect(await step(h, 3)).toMatchObject(approves);
    await updateBranch({ ".lgtmoose.yaml": yaml("never") });
    await push(edit("bravo", 7));
    const never = await step(h, 4);
    expect(never).toMatchObject(approves);
    expect(never.manifest.readSince).toBeUndefined();
  });

  it("gives reviewers the same prompts with the setting and without", async () => {
    await push(Object.fromEntries(PARTS.map((part) => [pathOf(part), partText(part)])));
    const at = headSha;
    const promptsWith = async (yaml: string) => {
      await git(work, "checkout", "--quiet", "-B", "base", "main");
      setBaseSha(await commit({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}${yaml}` }, "config"));
      const base = baseSha;
      const { h } = rechecking({ changedLines: LARGE });
      const { runId } = await prepare(h.deps, JOB, exec(1), SETTINGS);
      const { review } = readManifest(h.objects.get(runKeys(runId).prepared) ?? "");
      expect(review.jobs.some((job) => job.prompt !== undefined)).toBe(true);
      return JSON.stringify(review.jobs).replaceAll(base, "<base>");
    };
    const without = await promptsWith("review:\n  related_code: true\n");
    const setting = "review:\n  related_code: true\n  full_before_approval: after_large_changes\n";
    expect(await promptsWith(setting)).toBe(without);
    expect(headSha).toBe(at);
  });

  it.each(["always", undefined, "never"] as const)(
    "asks, compares and stores nothing more with %s",
    async (policy) => {
      const { h } = await reviewed({}, {}, null);
      if (policy !== undefined) h.deps.fullBeforeApproval = policy;
      const asked: string[] = [];
      h.deps.runs.postedSince = async () => void asked.push("runs") as undefined;
      h.deps.findings.findingsToReread = async () => {
        asked.push("findings");
        return [];
      };
      await push(edit("alpha"));
      const next = await step(h, 2);
      expect(next).toMatchObject(policy === "never" ? approves : waits);
      expect(asked).toEqual([]);
      expect(next.text).not.toContain("readSince");
      expect(summary(h)).not.toContain("can still count");
    },
  );

  it("waits when another file uses what changed, or too much changed", async () => {
    const { h } = await reviewed(
      {},
      { "src/uses/caller.ts": "export const callerValue = alphaWork(2);\n" },
    );
    await push(edit("alpha"));
    const used = await step(h, 2);
    expect(used).toMatchObject(waits);
    expect(used.manifest.readSince).toBeUndefined();
    expect(reasons(h)).toContain("files to read again: 1");
    // Once a review read the caller at this change, nothing is left.
    await push({ "src/uses/caller.ts": "export const callerValue = alphaWork(3);\n" });
    expect(await step(h, 3)).toMatchObject(approves);
    await push(
      Object.fromEntries(
        PARTS.map((part) => [pathOf(part), partText(part).replaceAll("+=", "-=")]),
      ),
    );
    expect(await step(h, 4)).toMatchObject(waits);
  });

  it("doesn't count a file whose read failed", async () => {
    const { h } = await reviewed();
    await push(edit("alpha"));
    expect((await step(h, 2, { missed: [pathOf("alpha")] })).holds).toContain("incomplete");
    const decided = await step(h, 3, { job: DECIDE });
    expect(decided.manifest.readSince).toBeUndefined();
    expect(decided.posted).not.toMatchObject({ event: "APPROVE" });
  });

  it("keeps the wait for a review that left out some of its files", async () => {
    const { h } = await reviewed();
    await push({ ...edit("alpha"), ...edit("bravo") });
    const next = await step(h, 2, { missed: [pathOf("bravo")] });
    expect(next.posted).not.toMatchObject({ event: "APPROVE" });
    expect(next.holds).toEqual(["incomplete"]);
    expect(summary(h)).not.toContain("still counts");
  });

  it("waits when this run closes a finding in a file it didn't read", async () => {
    const { h } = await reviewed();
    const open = finding({ path: pathOf("bravo"), line: 4, evidence: "  result += 1 * 5;" });
    await push(edit("bravo", 9));
    expect((await step(h, 2, { found: [open] })).posted).toMatchObject({
      event: "REQUEST_CHANGES",
    });
    await push({ "src/bravo/helper.ts": "export const bravoHelper = 1;\n" });
    const next = await step(h, 3, { fixed: true });
    expect(h.findings.rows).toMatchObject([{ status: "fixed" }]);
    expect(next.manifest.readSince?.due).toEqual([]);
    expect(next).toMatchObject(waits);
  });

  it("follows no lockfile, and takes a file the PR deletes as read", async () => {
    await git(work, "checkout", "--quiet", "main");
    setBaseSha(await commit({ "src/gone/gone.ts": "export const goneValue = 1;\n" }, "base"));
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "rm", "--quiet", "src/gone/gone.ts");
    const lock = (value: number) =>
      Array.from({ length: 300 }, (_, n) => `  pkg${n}: ${value}\n`).join("");
    const { h } = await reviewed({}, { "pnpm-lock.yaml": lock(1) });
    await push({ ...edit("alpha"), "pnpm-lock.yaml": lock(2) });
    const next = await step(h, 2);
    expect(reasons(h)).toEqual([]);
    expect(next).toMatchObject(approves);
  });
});

describe("an old answer never approves a new state", { timeout: 120_000 }, () => {
  /** A push whose run has an answer in its manifest, and `between` before it posts. */
  async function pushed(
    between: (h: Harness, runId: string) => Promise<void> | void,
    setup: Setup = {},
  ) {
    const { h, first } = await reviewed(setup);
    await push(edit("alpha"));
    const next = await step(h, 2, { between: (runId) => between(h, runId) });
    expect(next.manifest.readSince?.due).toEqual([]);
    return { h, first, next };
  }
  const NO_LONGER = "the earlier full review no longer counts";

  it("another run posted a review since", async () => {
    const { h, next } = await pushed((harnessed, runId) => {
      const { runs } = harnessed.runs;
      const own = runs.get(runId);
      const other = [...runs.values()][0];
      if (own === undefined || other === undefined) throw new Error("no runs");
      // Posted, at an earlier commit, so nothing else notices it.
      runs.set("other", { ...other, runId: "other", executionArn: "other", kind: "incremental" });
    });
    expect(next).toMatchObject(waits);
    expect(h.logs).toContain(NO_LONGER);
    expect(summary(h)).toContain("Approval waits for a full review");
    expect(summary(h)).not.toContain("still counts");
  });

  it("a finding closed since, in a file this run didn't read", async () => {
    const closed = (path: string) => async (h: Harness) => {
      await h.findings.saveFindings("pr-1", "x", headSha, [
        { finding: finding({ path }), fingerprint: "late", githubCommentId: 7 },
      ] as never);
      Object.assign(h.findings.rows.at(-1) ?? {}, { status: "fixed", closedAt: tick() });
    };
    const other = await pushed(closed(pathOf("bravo")));
    expect(other.next).toMatchObject(waits);
    expect(other.h.logs).toContain(NO_LONGER);
  });

  it("a finding closed since, in a file this run read", async () => {
    const { next } = await pushed(async (h) => {
      await h.findings.saveFindings("pr-1", "x", headSha, [
        { finding: finding({ path: pathOf("alpha") }), fingerprint: "late", githubCommentId: 7 },
      ] as never);
      Object.assign(h.findings.rows.at(-1) ?? {}, { status: "fixed", closedAt: tick() });
    });
    expect(next).toMatchObject(approves);
  });

  it("the head moved: a push or a force-push", async () => {
    const setup: Setup = {};
    const { next } = await pushed(async () => {
      setup.head = await commit(edit("bravo"), "another push");
    }, setup);
    expect(next.posted).not.toMatchObject({ event: "APPROVE" });
  });

  it("the base moved, so the diff is another one", async () => {
    const { h, next } = await pushed(async () => {
      // The base takes a commit of the PR's own.
      await git(work, "checkout", "--quiet", "main");
      await git(work, "merge", "--quiet", "--ff-only", "feature~1");
      setBaseSha(await commit({ "docs/x.md": "x\n" }, "base"));
      await git(work, "checkout", "--quiet", "feature");
    });
    expect(next).toMatchObject(waits);
    expect(h.logs).toContain(NO_LONGER);
  });

  it("the PR was retargeted, before prepare or after it", async () => {
    const at = { baseRef: "main", defaultBranch: "main", config: WALKTHROUGH_OFF, tipReads: [] };
    const { h, next } = await pushed(() => void (at.baseRef = "release"), { decline: at });
    expect(next).toMatchObject(waits);
    expect(h.logs).toContain(NO_LONGER);
    const again = await step(h, 3);
    expect(again.manifest.readSince).toBeUndefined();
    expect(again.posted).not.toMatchObject({ event: "APPROVE" });
  });

  it("a manifest with files due, as a later version may write it", async () => {
    const { h } = await reviewed();
    await push(edit("alpha"));
    const next = await step(h, 2, {
      between: (runId) => {
        const key = runKeys(runId).prepared;
        const text = h.objects.get(key) ?? "";
        expect(text).toContain('"due":[]');
        h.objects.set(key, text.replace('"due":[]', '"due":["src/total.ts"]'));
      },
    });
    expect(next).toMatchObject(waits);
  });

  it("the setting went back to always since prepare", async () => {
    const { next } = await pushed((h) => void (h.deps.fullBeforeApproval = "always"));
    expect(next).toMatchObject(waits);
  });

  it("the store can't say, at the post step", async () => {
    const { next } = await pushed((h) => {
      h.deps.findings.findingsToReread = async () => {
        throw new Error("no database");
      };
    });
    expect(next).toMatchObject(waits);
  });
});

describe("what prepare can't tell asks for a full review", { timeout: 120_000 }, () => {
  /** A run at a push, after `before` changed something. */
  async function after(before: (h: Harness, runId: string) => Promise<void> | void) {
    const { h, first } = await reviewed();
    await before(h, first.runId);
    const next = await step(h, 2);
    return { h, next };
  }

  it("goes by the database when the full review's manifest expired", async () => {
    const { next } = await after(async (h, runId) => {
      await push(edit("alpha"));
      h.objects.delete(runKeys(runId).prepared);
    });
    expect(next).toMatchObject(approves);
  });

  it("an expired manifest of a later review: what it read is due again", async () => {
    const { h } = await reviewed();
    await push(edit("alpha"));
    const second = await step(h, 2);
    expect(second).toMatchObject(approves);
    await push(edit("bravo"));
    h.objects.delete(runKeys(second.runId).prepared);
    const third = await step(h, 3);
    expect(third).toMatchObject(waits);
  });

  it("the full review was a shadow run, or a later one was", async () => {
    const { next } = await after(async (h, runId) => {
      await push(edit("alpha"));
      const run = h.runs.runs.get(runId);
      if (run !== undefined) run.shadow = true;
    });
    expect(next).toMatchObject(waits);
    const { h } = await reviewed();
    await push(edit("alpha", 9));
    const second = await step(h, 2);
    const run = h.runs.runs.get(second.runId);
    if (run !== undefined) run.shadow = true;
    await push(edit("bravo", 9));
    expect(await step(h, 3)).toMatchObject(waits);
  });

  it("takes rewritten history while the trees can be compared, else not", async () => {
    const { h, full } = await reviewed();
    await git(work, "reset", "--quiet", "--soft", baseSha);
    await push(edit("alpha"));
    await expect(git(work, "merge-base", "--is-ancestor", full, headSha)).rejects.toThrow();
    expect(await step(h, 2)).toMatchObject(approves);

    const gone = await reviewed();
    await push(edit("bravo", 3));
    for (const run of gone.h.runs.runs.values()) {
      if (run.result?.kept !== undefined) run.headSha = "d".repeat(40);
    }
    gone.h.objects.delete(runKeys(gone.first.runId).prepared);
    expect((await step(gone.h, 2)).manifest.readSince).toBeUndefined();
    expect(reasons(gone.h)).toContain("a reviewed commit is gone");
  });

  it("counts what the base changed in the PR's own files, and nothing else of it", async () => {
    const { h } = await reviewed();
    await updateBranch({ "src/other.ts": "export const other = 1;\n" });
    await push(edit("alpha"));
    expect(await step(h, 2)).toMatchObject(approves);
    // A push's review doesn't read a file again for what the base changed in it.
    const total = await git(work, "show", "main:src/total.ts");
    await updateBranch({ "src/total.ts": `${total}\nexport const totalLimit = 3;\n` });
    expect(await step(h, 3)).toMatchObject(waits);
    expect(reasons(h)).toEqual(["files to read again: 1"]);
  });

  it("a rule file changed on the base", async () => {
    const { h } = await reviewed();
    await updateBranch({ "AGENTS.md": "Never use a loop.\n" });
    await push(edit("alpha"));
    expect(await step(h, 2)).toMatchObject(waits);
    expect(reasons(h)).toContain("rules for reviewers changed on the base branch");
  });

  it("doesn't count what a review read by other rules", async () => {
    const { h } = await reviewed();
    await updateBranch({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}review:\n  related_code: false\n` });
    await push(edit("alpha"));
    expect(await step(h, 2)).toMatchObject(waits);
    await updateBranch({ ".lgtmoose.yaml": WALKTHROUGH_OFF });
    await push(edit("bravo"));
    expect(await step(h, 3)).toMatchObject(waits);
    expect(reasons(h).at(-1)).toBe("files to read again: 1");
  });

  it("the base went back, so the diff has more than any review read", async () => {
    // The base has the first commit of the PR when the full review reads the rest.
    await git(work, "checkout", "--quiet", "main");
    await git(work, "merge", "--quiet", "--ff-only", "feature");
    setBaseSha(await git(work, "rev-parse", "HEAD"));
    await git(work, "checkout", "--quiet", "feature");
    const { h } = await reviewed();
    await git(work, "checkout", "--quiet", "main");
    await git(work, "reset", "--quiet", "--hard", "HEAD~1");
    setBaseSha(await git(work, "rev-parse", "HEAD"));
    await git(work, "checkout", "--quiet", "feature");
    await push(edit("alpha"));
    expect((await step(h, 2)).manifest.readSince).toBeUndefined();
    expect(reasons(h)).toEqual(["a file's change isn't the one that was read, though its text is"]);
  });

  it("more commits were reviewed since than it compares", async () => {
    const { h } = await reviewed();
    const limits = SINCE_FULL_LIMITS as { commits: number };
    const { commits } = limits;
    try {
      limits.commits = 1;
      await push(edit("alpha"));
      expect(await step(h, 2)).toMatchObject(approves);
      await push(edit("bravo"));
      expect(await step(h, 3)).toMatchObject(waits);
      expect(reasons(h)).toEqual(["too many commits were reviewed since"]);
    } finally {
      limits.commits = commits;
    }
  });

  it("a finding closed since the full review, in a file not read after", async () => {
    const { h } = await reviewed();
    await h.findings.saveFindings("pr-1", "x", headSha, [
      { finding: finding({ path: pathOf("bravo") }), fingerprint: "late", githubCommentId: 7 },
    ] as never);
    Object.assign(h.findings.rows[0] ?? {}, { status: "fixed", closedAt: tick() });
    await push(edit("alpha"));
    expect(await step(h, 2)).toMatchObject(waits);
    await push(edit("bravo"));
    const read = await step(h, 3);
    expect(read).toMatchObject(approves);
    expect(read.manifest.readSince?.closed).toEqual(["f0"]);
    // Nothing moved since: a decision made again takes it as settled.
    expect((await step(h, 4, { job: DECIDE })).posted).toMatchObject({ event: "APPROVE" });
  });

  it("still takes a full review when a person asks for one", async () => {
    const { h } = await reviewed();
    await push(edit("alpha"));
    const next = await step(h, 2, { job: FULL_REVIEW });
    expect(next.manifest.review.kind).toBe("full");
    expect(next.manifest.readSince).toBeUndefined();
    expect(next).toMatchObject(approves);
  });
});

describe("what later reviews and findings change", { timeout: 120_000 }, () => {
  const saved = (path: string, more: object = {}) => ({
    finding: finding({ path, ...more }),
    fingerprint: `fp:${path}`,
    githubCommentId: 7,
  });

  const BIG = "src/large/large.ts";
  /** A PR of all parts and two files that are each a batch of their own, not reviewed yet. */
  async function inBatches() {
    const big = (name: string) =>
      Array.from({ length: 1600 }, (_, n) => `export const ${name}${n} = ${n};\n`).join("");
    const parts = PARTS.map((part) => [pathOf(part), partText(part)]);
    const files = { [BIG]: big("large"), "src/other/other.ts": big("other") };
    await push({ ...Object.fromEntries(parts), ...files });
    const { h } = rechecking({ changedLines: LARGE });
    h.deps.shadow = false;
    h.deps.fullBeforeApproval = "after_large_changes";
    return { h };
  }

  it("a protected finding whose file was renamed asks for a full review", async () => {
    const { h } = await reviewed();
    const money = saved(pathOf("bravo"), { rule_category: "money" });
    await h.findings.saveFindings("pr-1", "x", headSha, [money] as never);
    Object.assign(h.findings.rows[0] ?? {}, { status: "declined" });
    await git(work, "mv", pathOf("bravo"), "src/bravo/renamedWork.ts");
    await push({});
    await step(h, 2);
    await push(edit("alpha"));
    expect(await step(h, 3)).toMatchObject(waits);
    expect(reasons(h).at(-1)).toMatch(/protected category is in no file/);
  });

  it("goes by a file's newest read", async () => {
    const { h } = await reviewed();
    await push(edit("alpha"));
    await step(h, 2);
    await push(edit("alpha", 8));
    await step(h, 3);
    await push(edit("bravo"));
    expect(await step(h, 4)).toMatchObject(approves);
  });

  it("doesn't take a file as read whose batch had more findings than one may", async () => {
    const { h } = await inBatches();
    const nits = Array.from({ length: 60 }, (_, n) =>
      finding({
        severity: "nit",
        path: BIG,
        line: n + 1,
        title: `Nit ${n}`,
        body: `Nit number ${n}.`,
        evidence: `export const large${n} = ${n};`,
      }),
    );
    const first = await step(h, 1, { found: nits });
    expect(first.posted).toMatchObject({ event: "APPROVE", complete: true });
    const recorded = h.runs.runs.get(first.runId)?.files.map((file) => file.path);
    expect(recorded).toContain(pathOf("alpha"));
    expect(recorded).not.toContain(BIG);
    // The next review reads it again, and again can't say it did. A decision made again reads none.
    await push(edit("alpha"));
    expect(await step(h, 2, { found: nits })).toMatchObject(waits);
    expect((await step(h, 3, { job: DECIDE })).posted).toMatchObject({ event: "COMMENT" });
    expect(reasons(h).at(-1)).toBe("files to read again: 1");
  });

  it("looks at findings closed since the review began that a later run finished", async () => {
    const { h } = await inBatches();
    const first = await step(h, 1, { missed: [BIG] });
    expect(first.posted).toMatchObject({ complete: false });
    const late = saved(pathOf("charlie"));
    await h.findings.saveFindings("pr-1", first.runId, headSha, [late] as never);
    Object.assign(h.findings.rows[0] ?? {}, { status: "fixed", closedAt: tick() });
    const rest = await step(h, 2, { job: REST });
    expect(rest.manifest.restOf).toEqual({ runId: first.runId, root: first.runId });
    expect(rest.posted).toMatchObject({ event: "APPROVE", complete: true });
    await push(edit("alpha"));
    expect(await step(h, 3)).toMatchObject(waits);
    expect(reasons(h).at(-1)).toBe("files to read again: 1");
  });

  it("asks for a full review when one commit was reviewed at two merge bases", async () => {
    // As above: the base has the PR's first commit, then not, and the same head is reviewed twice.
    await git(work, "checkout", "--quiet", "main");
    await git(work, "merge", "--quiet", "--ff-only", "feature");
    setBaseSha(await git(work, "rev-parse", "HEAD"));
    await git(work, "checkout", "--quiet", "feature");
    const { h, full } = await reviewed();
    await git(work, "checkout", "--quiet", "main");
    await git(work, "reset", "--quiet", "--hard", "HEAD~1");
    setBaseSha(await git(work, "rev-parse", "HEAD"));
    await git(work, "checkout", "--quiet", "feature");
    const again = await step(h, 2);
    expect(headSha).toBe(full);
    expect(again.manifest.review.jobs.flatMap((job) => job.files)).toEqual(["src/total.ts"]);
    await push(edit("alpha"));
    expect(await step(h, 3)).toMatchObject(waits);
    expect(reasons(h).at(-1)).toMatch(/isn't the one that was read/);
  });
});

describe("readSinceNotice", () => {
  const answer = {
    due: [],
    newest: "r",
    closed: [],
    full: { runId: "r", headSha: "a".repeat(64) },
  };
  const shown = (read: number, files: number) => {
    const notice = readSinceNotice({ ...answer, read, files });
    // As the summary cuts it.
    expect(notice.length).toBeLessThanOrEqual(300);
    return notice;
  };

  it("fits whole in the summary, also with the longest counts", () => {
    expect(shown(1000, 1000)).toMatch(
      /This isn't another full review: later reviews read 1000 of the pull request's 1000 reviewed files, each one's whole diff with a focus on its newest lines\.$/,
    );
    expect(shown(9999, 9999)).toMatch(/newest lines\.$/);
  });

  it("says nothing of how files were read when none was", () => {
    expect(shown(0, 1)).toMatch(/read 0 of the pull request's 1 reviewed file\.$/);
  });
});

describe("shownWhole", () => {
  it("has the files of batches with a prompt, at full depth, that weren't done before", () => {
    const review = {
      jobs: [
        { prompt: "p", files: ["full.ts", "light.ts", "done.ts"] },
        { files: ["no-prompt.ts"] },
      ],
      done: [{ path: "done.ts" }],
      plan: {
        files: ["full.ts", "light.ts", "done.ts", "no-prompt.ts"].map((path) => ({
          file: { path },
          depth: path === "light.ts" ? "light" : "full",
        })),
      },
    } as unknown as Parameters<typeof shownWhole>[0];
    expect(shownWhole(review)).toEqual(["full.ts"]);
  });
});

describe("stillCounts", () => {
  it("needs the head the answer is for", async () => {
    const pr = { headSha: "a", baseRef: "main", baseSha: "b" };
    const review = { pr, jobs: [], done: [], plan: { files: [] } };
    const ask = (now: object) =>
      stillCounts(
        {
          runs: { newestReview: async () => ({ runId: "r" }) },
          findings: { findingsToReread: async () => [] },
          log: () => undefined,
        } as never,
        { pull: async () => ({ ...pr, ...now }) } as never,
        { owner: "acme", repo: "shop", number: 1 } as never,
        { runId: "own", pullRequestId: "pr-1" },
        { full: { runId: "r", headSha: "f" }, due: [], newest: "r", closed: [], read: 0, files: 1 },
        review as never,
      );
    expect(await ask({})).toBe(true);
    expect(await ask({ headSha: "c" })).toBe(false);
  });
});
