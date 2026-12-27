import { runsWhenPaused } from "./dispatch.js";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  PERSON_EVENT_BUDGET,
  VERIFY_RUNS_ENV,
  budgetsSchema,
  chainConfigEnv,
  parseDeployConfig,
  personChainEvents,
  personWaitEvents,
  type ChainConfig,
} from "@lgtmoose/config";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { cloneAtSha } from "@lgtmoose/git";
import { runKeys, type PullReader, type PullRequest } from "@lgtmoose/pipeline";
import type { CheckRunInput, Poster } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CREDENTIALS_CHECK_TITLE,
  CREDENTIALS_NOTICE_MARKER,
  credentialsNoticeKey,
  noteCredentialsAdded,
} from "./access-gate.js";
import type { AuthorCredentialLookup } from "./author-credentials.js";
import { drizzleRunStore, tarArchive } from "./aws.js";
import { readReviewSettings } from "./env.js";
import type { WorkflowJob } from "./job.js";
import type { ControlDeps, FindingRecord, FindingStore, RunStore } from "./ports.js";
import { prepare, type PrepareSettings, type RunManifest } from "./prepare.js";
import { resumedAttempts } from "./post.js";
import {
  RUNTIME_READS,
  chainWith,
  readRuntimeFile,
  runtimeWithOverrides,
} from "./runtime-settings.js";
import { verifierPerson } from "./verify.js";
import type { PendingReply, ReplyStore } from "./replies.js";
import {
  settleStaleSpend,
  type DispatchedBatch,
  type SpendSnapshot,
  type SpendStore,
  type TenantBudgetCaps,
} from "./spend.js";

const exec = promisify(execFile);
const HOOK_TIMEOUT = 30_000;
const EXECUTION = "arn:aws:states:eu-west-1:123456789012:execution:review:abc";
const AUTHOR_ID = 583231;
/** The n-th run's ID, from 1. */
const runId = (n: number) => `0b6f6d8e-3c1a-4c3e-9a51-${String(n).padStart(12, "0")}`;

let root: string;
let work: string;
let remote: string;
let baseSha: string;
let headSha: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return stdout.trim();
}

async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), text);
  }
  await git(work, "add", "--all");
  await git(work, "commit", "--quiet", "-m", message);
  await git(work, "push", "--quiet", "--force", "--all", "origin");
  return git(work, "rev-parse", "HEAD");
}

/** The base's `.lgtmoose.yaml` in these tests: no walkthrough (NIC-1641). */
const WALKTHROUGH_OFF = "walkthrough:\n  enabled: false\n";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lgtmoose-prepare-"));
  work = join(root, "work");
  remote = join(root, "remote.git");
  await exec("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"]) {
    await git(remote, "config", key, "true");
  }
  await exec("git", ["init", "--quiet", "--initial-branch=main", work]);
  for (const [key, value] of [
    ["user.name", "Fixture"],
    ["user.email", "fixture@example.com"],
    ["commit.gpgsign", "false"],
  ] as const) {
    await git(work, "config", key, value);
  }
  await git(work, "remote", "add", "origin", remote);
  baseSha = await commit(
    // No walkthrough (NIC-1641): each test plans only the batches it's about.
    { ".lgtmoose.yaml": WALKTHROUGH_OFF, "src/total.ts": "export const total = 1;\n" },
    "base",
  );
  await git(work, "checkout", "--quiet", "-b", "feature");
  headSha = await commit({ "src/total.ts": "export const total = 2;\n" }, "head");
}, HOOK_TIMEOUT);

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const claude = {
  id: "claude",
  harness: "claude-code",
  credentials: "personal",
  auth: ["oauth-token", "api-key"],
} as const;
const codex = {
  id: "codex",
  harness: "codex",
  credentials: "personal",
  auth: ["chatgpt-login", "api-key"],
} as const;
const bedrock = { id: "bedrock", harness: "claude-code", auth: "bedrock" } as const;

function accessConfig(input: object): ChainConfig {
  return parseDeployConfig({ allowedOrgs: ["lgtmoose"], ...input });
}

const PERSONAL = accessConfig({ providers: [claude, codex, bedrock] });

function job(overrides: Partial<WorkflowJob> = {}): WorkflowJob {
  return {
    installationId: 7,
    repo: "acme/app",
    prNumber: 12,
    kind: "pr_updated",
    ...overrides,
  } as WorkflowJob;
}

interface Comment {
  id: number;
  body: string;
}

interface Setup {
  /** The PR's author, as GitHub says. */
  pr?: Partial<PullRequest>;
  /** What the author has stored, or a lookup that fails. */
  stored?: string[] | "fails";
  /** How many accounts the author stored, by provider: one for each of `stored` when left out. */
  accounts?: Record<string, number> | "fails";
  /** Replies waiting for the reply judge. */
  replies?: PendingReply[];
  /** Personal credentials cooling down, by `provider_cooldowns` key. */
  cooling?: string[];
  findings?: FindingRecord[];
  /** Every post to GitHub fails, as in an outage. */
  postsFail?: boolean;
  /** The head the PR was last reviewed at. */
  lastReviewedSha?: string;
  /** The bucket, shared with an earlier harness. */
  objects?: Map<string, string>;
  /** The repo's `.lgtmoose.yaml` at the base: read only when given. */
  repoConfig?: string;
  /** Labels removed from the PR. */
  removedLabels?: string[];
  /** Earlier runs of the PR that didn't post, newest first. */
  unposted?: string[];
  /** Automatic reviews of the PR are paused now. */
  paused?: boolean;
}

function harness(setup: Setup = {}) {
  const objects = setup.objects ?? new Map<string, string>();
  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  const turnedAway: string[] = [];
  const turnedAwayJobs: object[] = [];
  const checkRuns: CheckRunInput[] = [];
  /** The PR's comments "on GitHub", by ID. */
  const comments = new Map<number, Comment>();
  const commentWrites: { id: number; created: boolean }[] = [];
  const clones = { count: 0 };
  const spendCalls: string[] = [];
  const lookups: { userId: number; ids: readonly string[] }[] = [];
  /** The take of replies and explains, in order: `taking` (recorded), `reply`, `explain`, `plan`. */
  const takes: string[] = [];
  let nextComment = 100;
  let runs = 0;

  const pull: PullRequest = {
    title: "Fix totals",
    body: "",
    author: "dev",
    authorId: AUTHOR_ID,
    authorType: "human",
    fromFork: false,
    headSha,
    headRef: "feature",
    baseSha,
    baseRef: "main",
    state: "open",
    ...setup.pr,
  };
  const reader: PullReader = {
    pull: async () => ({ ...pull, headSha }),
    comments: async () => [],
    ...(setup.repoConfig === undefined ? {} : { fileAt: async () => setup.repoConfig }),
  };
  const poster = {
    async completeCheckRun(_pull: unknown, input: CheckRunInput) {
      if (setup.postsFail === true) throw new Error("GitHub 502");
      checkRuns.push(input);
      return 1;
    },
    async upsertSummaryComment(_pull: unknown, body: string, id?: number, marker?: string) {
      if (setup.postsFail === true) throw new Error("GitHub 502");
      const markerTag = marker === undefined ? undefined : `<!-- ${marker} -->`;
      const full = markerTag === undefined ? body : `${body}\n\n${markerTag}`;
      const found =
        id ??
        [...comments.values()].find((c) => markerTag !== undefined && c.body.includes(markerTag))
          ?.id;
      if (found !== undefined) {
        comments.set(found, { id: found, body: full });
        commentWrites.push({ id: found, created: false });
        return { id: found, created: false };
      }
      const created = nextComment++;
      comments.set(created, { id: created, body: full });
      commentWrites.push({ id: created, created: true });
      return { id: created, created: true };
    },
    labels: () => ({
      async removePrLabel(name: string) {
        setup.removedLabels?.push(name);
      },
    }),
    async editMarkedComment(_pull: unknown, marker: string, body: string) {
      const markerTag = `<!-- ${marker} -->`;
      const found = [...comments.values()].find((c) => c.body.includes(markerTag));
      if (found === undefined) return "none" as const;
      comments.set(found.id, { id: found.id, body: `${body}\n\n${markerTag}` });
      return "edited" as const;
    },
  } as unknown as Poster;

  const runStore = {
    async startRun() {
      runs += 1;
      return {
        runId: runId(runs),
        pullRequestId: "pr-1",
        summaryCommentId: undefined,
        lastReviewedSha: setup.lastReviewedSha,
        statusLabel: undefined,
        lastReviewEvent: undefined,
        lastReviewId: undefined,
        headSha,
        executionArn: EXECUTION,
      };
    },
    async supersedeRun() {},
    async armRequestedReview() {},
    async requestedReviewHead() {
      return undefined;
    },
    async forgetRequestedReview() {},
    async noteRequestedRun() {},
    async automaticReviews() {
      return 0;
    },
    async paused() {
      return setup.paused === true;
    },
    async turnAwayRun(_runId: string, reason: string, job?: object) {
      turnedAway.push(reason);
      if (job !== undefined) turnedAwayJobs.push(job);
    },
    async unpostedRuns() {
      return setup.unposted ?? [];
    },
    async reviewedFiles() {
      return [];
    },
    async takingReplies() {
      takes.push("taking");
    },
    async setPlan() {
      takes.push("plan");
    },
    personCooldowns: {
      async cooledUntil(keys: readonly string[]) {
        const until = new Date(Date.now() + 60_000);
        return new Map(
          keys.filter((key) => setup.cooling?.includes(key)).map((key) => [key, until]),
        );
      },
    },
  } as unknown as RunStore;
  const findingStore = {
    async trackedFindings() {
      return setup.findings ?? [];
    },
  } as unknown as FindingStore;
  /** Replies marked judged or skipped, by status. */
  const finished = new Map<string, string>();
  const replies: ReplyStore | undefined =
    setup.replies === undefined
      ? undefined
      : {
          add: async () => true,
          take: async (_id, _limit, what) => {
            takes.push(what ?? "reply");
            return what === "explain"
              ? []
              : (setup.replies ?? []).filter((reply) => !finished.has(reply.id));
          },
          finish: async (ids, status) => {
            for (const id of ids) finished.set(id, status);
          },
          failed: async () => undefined,
        };
  const lookup: AuthorCredentialLookup = {
    async stored(userId, ids) {
      lookups.push({ userId, ids });
      if (setup.stored === "fails") {
        throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
      }
      const stored = setup.stored ?? [];
      return ids.filter((id) => stored.includes(id));
    },
    async accounts(_userId, id) {
      if (setup.accounts === "fails") throw new Error("Rate exceeded");
      return setup.accounts?.[id] ?? ((setup.stored ?? []).includes(id) ? 1 : 0);
    },
  };
  // Every spend call is a reservation or a read: none may happen on a turned-away run.
  const spendStore = new Proxy(
    {},
    {
      get: (_target, name) => async () => {
        // Drops what an earlier try reserved: here, nothing.
        if (name === "release") return;
        spendCalls.push(String(name));
        throw new Error("no spend in this test");
      },
    },
  ) as SpendStore;

  const deps: ControlDeps = {
    store: {
      putText: async (key, body) => void objects.set(key, body),
      putFile: async () => undefined,
      getText: async (key) => objects.get(key),
      createText: async () => undefined,
      replaceText: async () => undefined,
      getTagged: async () => undefined,
      deleteIfMatch: async () => undefined,
      delete: async (key) => void objects.delete(key),
    },
    runs: runStore,
    findings: findingStore,
    tokens: { succeed: async () => undefined, fail: async () => undefined },
    async github() {
      return {
        reader,
        slug: async () => "moose-bot",
        threads: { reviewThreads: async () => [] },
        token: async () => "",
        poster: () => poster,
      };
    },
    async clone(options) {
      clones.count += 1;
      return cloneAtSha(options);
    },
    cloneUrl: () => pathToFileURL(remote).href,
    async workDir() {
      const dir = await mkdtemp(join(root, "task-"));
      return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
    },
    archive: tarArchive,
    log: (message, fields) => {
      logs.push({ message, ...(fields === undefined ? {} : { fields }) });
    },
    authorCredentials: lookup,
    dashboardUrl: async () => "https://dash.example.com/",
    ...(replies === undefined ? {} : { replies }),
  };
  return {
    deps,
    objects,
    logs,
    turnedAway,
    turnedAwayJobs,
    finished,
    checkRuns,
    comments,
    commentWrites,
    clones,
    spendCalls,
    lookups,
    takes,
    /** With spend caps on, so a reservation would show. */
    withSpend(): ControlDeps {
      return { ...deps, spend: { store: spendStore, budgets: {} as never } };
    },
  };
}

const settings = (config: ChainConfig = PERSONAL, extra: Partial<PrepareSettings> = {}) => ({
  model: "sonnet",
  batchTimeoutMs: 60_000,
  chain: config,
  ...extra,
});

describe("the access gate in the prepare step", () => {
  it("turns away a run for replies on a reviewed head with nothing posted, leaving the PR as it was", async () => {
    for (const requested of ["replies", "explain"] as const) {
      const h = harness({ lastReviewedSha: headSha });
      const output = await prepare(h.withSpend(), job({ requested }), EXECUTION, settings());
      expect(output).toEqual({ runId: runId(1), superseded: true, batches: [] });
      expect(h.turnedAway).toEqual(["conversation_credentials"]);
      // No check run to block a reviewed head, no comment saying it wasn't reviewed.
      expect(h.checkRuns).toEqual([]);
      expect(h.commentWrites).toEqual([]);
      expect(h.clones.count).toBe(0);
      expect(h.spendCalls).toEqual([]);
    }
  });

  it("says why a verify-plan run makes no plan when the author stored no credential (NIC-1284)", async () => {
    for (const lastReviewedSha of [headSha, undefined]) {
      const h = harness(lastReviewedSha === undefined ? {} : { lastReviewedSha });
      const said: string[] = [];
      const github = h.deps.github.bind(h.deps);
      h.deps.github = async (installationId) => ({
        ...(await github(installationId)),
        conversation: {
          reply: async () => {},
          comment: async (_target, body) => {
            said.push(body);
          },
          resolveThread: async () => {},
        },
      });
      const output = await prepare(
        h.withSpend(),
        job({ requested: "verify_plan", actor: "dev" }),
        EXECUTION,
        settings(),
      );
      expect(output).toEqual({ runId: runId(1), superseded: true, batches: [] });
      expect(h.turnedAway).toEqual(["conversation_credentials"]);
      // Only the plan's answer: no check run, no credentials notice, no clone or spend.
      expect(said).toEqual([
        expect.stringContaining(
          `No verification plan was made for ${headSha.slice(0, 7)}: the pull request's author hasn't stored`,
        ),
      ]);
      expect(h.checkRuns).toEqual([]);
      expect(h.commentWrites).toEqual([]);
      expect(h.clones.count).toBe(0);
      expect(h.spendCalls).toEqual([]);
    }
  });

  it("turns away a requested review of a reviewed head with the comment, keeping its check run", async () => {
    for (const requested of ["review", "full_review"] as const) {
      const h = harness({ lastReviewedSha: headSha });
      await prepare(h.withSpend(), job({ requested, actor: "dev" }), EXECUTION, settings());
      expect(h.turnedAway).toEqual(["credentials_reviewed_head"]);
      // No action_required check run to replace the passing one on the reviewed head.
      expect(h.checkRuns).toEqual([]);
      expect(h.commentWrites).toEqual([expect.objectContaining({ created: true })]);
      expect([...h.comments.values()][0]?.body).toContain(
        "**This commit was reviewed; a new review needs @dev's own credentials.**",
      );
      expect(h.clones.count).toBe(0);
    }
    // Unless the diff changed with the base since (NIC-2363): its check run asks for them.
    const moved = harness({ lastReviewedSha: headSha });
    moved.deps.runs.headReview = async () => ({
      runId: "run-0",
      complete: true,
      baseSha: "9".repeat(40),
    });
    const full = job({ requested: "full_review", actor: "dev" });
    await prepare(moved.withSpend(), full, EXECUTION, settings());
    expect(moved.turnedAway).toEqual(["credentials_required"]);
    expect(moved.checkRuns).toMatchObject([{ conclusion: "action_required" }]);
    // A notice that said the PR was reviewed on their credentials says this instead: they have
    // none stored now.
    const said = harness({
      lastReviewedSha: headSha,
      objects: new Map([[credentialsNoticeKey("acme/app", 12), JSON.stringify({ done: true })]]),
    });
    await prepare(
      said.withSpend(),
      job({ requested: "review", actor: "dev" }),
      EXECUTION,
      settings(),
    );
    expect(said.turnedAway).toEqual(["credentials_reviewed_head"]);
    expect(said.commentWrites).toHaveLength(1);
    expect([...said.comments.values()][0]?.body).toContain(
      "**This commit was reviewed; a new review needs @dev's own credentials.**",
    );
    // On a head not yet reviewed: the check run too.
    const fresh = harness({ lastReviewedSha: "c".repeat(40) });
    await prepare(
      fresh.withSpend(),
      job({ requested: "review", actor: "dev" }),
      EXECUTION,
      settings(),
    );
    expect(fresh.checkRuns).toHaveLength(1);
  });

  it("gates a run for replies on a head not yet reviewed as a review: it reviews the new code", async () => {
    const h = harness({ lastReviewedSha: "c".repeat(40) });
    await prepare(h.withSpend(), job({ requested: "replies" }), EXECUTION, settings());
    expect(h.turnedAway).toEqual(["credentials_required"]);
    expect(h.checkRuns).toHaveLength(1);
    expect(h.commentWrites).toEqual([expect.objectContaining({ created: true })]);
  });

  it("turns away a push with a duty to answer replies too: a conversation-only run would be (NIC-1209)", async () => {
    // A reply was a duplicate of the push's run while it prepared: its duty is on the run.
    const h = harness();
    const asked: string[] = [];
    h.deps.runs.carriesConversation = async (executionArn) => {
      asked.push(executionArn);
      return true;
    };
    const output = await prepare(h.withSpend(), job(), EXECUTION, settings());
    expect(output).toEqual({ runId: runId(1), superseded: true, batches: [] });
    // Turned away as the review it is, so it's queued again once the author stores one.
    expect(h.turnedAway).toEqual(["credentials_required"]);
    expect(h.clones.count).toBe(0);
    expect(h.spendCalls).toEqual([]);
    // As a run that took over a run for replies.
    const took = harness();
    await prepare(took.withSpend(), job({ answersConversation: true }), EXECUTION, settings());
    expect(took.turnedAway).toEqual(["credentials_required"]);
    expect(took.clones.count).toBe(0);
  });

  it("turns away an author with nothing stored: one check run and one comment, no clone, no spend", async () => {
    const h = harness();
    const output = await prepare(h.withSpend(), job(), EXECUTION, settings());
    expect(output).toEqual({ runId: runId(1), superseded: true, batches: [] });
    expect(h.turnedAway).toEqual(["credentials_required"]);
    expect(h.clones.count).toBe(0);
    expect(h.spendCalls).toEqual([]);
    expect(h.lookups).toEqual([{ userId: AUTHOR_ID, ids: ["claude", "codex"] }]);
    expect(h.checkRuns).toEqual([
      expect.objectContaining({
        headSha,
        conclusion: "action_required",
        title: CREDENTIALS_CHECK_TITLE,
        externalId: runId(1),
      }),
    ]);
    expect(h.comments.size).toBe(1);
    const [comment] = [...h.comments.values()];
    expect(comment?.body).toContain("**LGTMoose hasn't reviewed this pull request yet.**");
    expect(comment?.body).toContain("@dev hasn't added any");
    expect(comment?.body).toContain("then push or comment `@moose-bot review`:");
    expect(comment?.body).toContain(
      "| `claude` | Claude plan token or Anthropic API key | [Contributors page](https://dash.example.com/contributors), or `pnpm lgtmoose auth claude --mine --id claude` (Claude plan token), `pnpm lgtmoose auth api-key --provider anthropic --mine --id claude` (Anthropic API key) |",
    );
    expect(comment?.body).toContain("| `codex` | ChatGPT sign-in or OpenAI API key |");
    expect(comment?.body).not.toContain("bedrock");
    expect(comment?.body).toContain(
      "Your credential is used only for PRs you open, never for anyone else's.",
    );
    expect(comment?.body).toContain(`<!-- ${CREDENTIALS_NOTICE_MARKER} -->`);
  });

  it("never reviews a credentials wait whose label came off, even with the label back: it says it waits", async () => {
    // The reconciler queued it as `labelGone` once the label was gone; the label was then added
    // again (by anyone) before the run: that's a label run of its own, gated as any.
    const h = harness({
      stored: ["claude"],
      pr: { labels: ["lgtmoose:review"] },
      repoConfig: "review:\n  trigger: label\n",
    });
    const output = await prepare(
      h.withSpend(),
      job({ kind: "pr_labeled", actor: "some-bot", botActor: true, labelGone: true }),
      EXECUTION,
      settings(),
    );
    expect(output.batches).toEqual([]);
    expect(h.turnedAway).toEqual(["trigger"]);
    expect(h.clones.count).toBe(0);
    expect(h.spendCalls).toEqual([]);
    // Its check run says it waits for the label, in place of the one asking for credentials.
    expect(h.checkRuns).toEqual([
      expect.objectContaining({ headSha, title: expect.not.stringContaining("credential") }),
    ]);
  });

  it("waits as a push once a credentials wait whose label came off is let through by a changed trigger", async () => {
    // The trigger moved to auto since the reconciler queued it; the author has nothing stored.
    const h = harness({
      pr: { labels: [] },
      repoConfig: "review:\n  trigger: auto\n",
      paused: true,
    });
    await prepare(
      h.withSpend(),
      job({ kind: "pr_labeled", actor: "dev", labelGone: true, pausedPr: true }),
      EXECUTION,
      settings(),
    );
    // pausedPr holds it: nothing reviewed, nothing turned away for credentials. It waits for
    // `resume`, and its check run (in place of the credentials one) says the PR is paused.
    expect(h.turnedAway).toEqual(["trigger"]);
    expect(h.checkRuns).toHaveLength(1);
    expect(h.checkRuns[0]?.title).toBe("Automatic reviews are paused");
    expect(h.checkRuns[0]?.summary).toContain("Automatic reviews are paused on this pull request.");
    expect(h.checkRuns[0]?.summary).toMatch(/`@[\w-]+ review` to review it now\./);
    expect(h.checkRuns[0]?.summary).toMatch(
      /`@[\w-]+ resume` restarts automatic reviews from the next push\./,
    );
    expect(h.checkRuns[0]?.summary).not.toContain("credential");
    // Resumed after the dispatcher marked it: the pause read now wins, and it's gated as the push
    // it stands for (turned away for credentials, as a push).
    const resumed = harness({ pr: { labels: [] }, repoConfig: "review:\n  trigger: auto\n" });
    await prepare(
      resumed.withSpend(),
      job({ kind: "pr_labeled", actor: "dev", labelGone: true, pausedPr: true }),
      EXECUTION,
      settings(),
    );
    expect(resumed.turnedAway).toEqual(["credentials_required"]);
    expect(resumed.turnedAwayJobs).toEqual([{ kind: "pr_updated", actor: "dev" }]);
    // Paused after it was dispatched unmarked: held all the same.
    const pausedSince = harness({
      pr: { labels: [] },
      repoConfig: "review:\n  trigger: auto\n",
      paused: true,
    });
    await prepare(
      pausedSince.withSpend(),
      job({ kind: "pr_labeled", actor: "dev", labelGone: true }),
      EXECUTION,
      settings(),
    );
    expect(pausedSince.turnedAway).toEqual(["trigger"]);
    expect(pausedSince.checkRuns[0]?.title).toBe("Automatic reviews are paused");
    const free = harness({ pr: { labels: [] }, repoConfig: "review:\n  trigger: auto\n" });
    await prepare(
      free.withSpend(),
      job({ kind: "pr_labeled", actor: "dev", labelGone: true }),
      EXECUTION,
      settings(),
    );
    // Turned away for credentials as the push it stands for: queued again once they're stored,
    // it's a push, which the dispatcher doesn't start on a paused PR.
    expect(free.turnedAway).toEqual(["credentials_required"]);
    expect(free.turnedAwayJobs).toEqual([{ kind: "pr_updated", actor: "dev" }]);
    expect(runsWhenPaused({ kind: "pr_updated" })).toBe(false);
  });

  it("doesn't tell the author to push where a push wouldn't start a review", async () => {
    // `label_once`: the turned-away run took the review label off, so the author's push after
    // adding a credential is turned away by its trigger. The reconciler queues this run again.
    const removedLabels: string[] = [];
    const once = harness({
      pr: { labels: ["lgtmoose:review"] },
      repoConfig: "review:\n  trigger: label\n  label_once: true\n",
      removedLabels,
    });
    await prepare(
      once.withSpend(),
      job({ kind: "pr_labeled", label: "lgtmoose:review" }),
      EXECUTION,
      settings(),
    );
    expect(once.turnedAway).toEqual(["credentials_required"]);
    expect(removedLabels).toEqual(["lgtmoose:review"]);
    const [comment] = [...once.comments.values()];
    expect(comment?.body).toContain(
      "Add one of these, and LGTMoose queues a review once you have:",
    );
    expect(comment?.body).not.toContain("then push");
    expect(once.checkRuns[0]?.summary).toContain("A review is queued once they have.");
    expect(once.checkRuns[0]?.summary).not.toContain("push");
    // `on_push: manual` after a review: the same.
    const manual = harness({
      lastReviewedSha: "c".repeat(40),
      repoConfig: "review:\n  on_push: manual\n",
    });
    await prepare(
      manual.withSpend(),
      job({ requested: "review", actor: "lead" }),
      EXECUTION,
      settings(),
    );
    expect([...manual.comments.values()][0]?.body).not.toContain("then push");
    // Into a skipped target: the same, whatever the trigger.
    const skipped = harness({
      repoConfig: "review:\n  trigger: auto\n  skip_target_branches: [main]\n",
    });
    await prepare(
      skipped.withSpend(),
      job({ requested: "review", actor: "lead" }),
      EXECUTION,
      settings(),
    );
    expect([...skipped.comments.values()][0]?.body).toContain(
      "Add one of these, and LGTMoose queues a review once you have:",
    );
    expect(skipped.checkRuns[0]?.summary).toContain("A review is queued once they have.");
    expect(skipped.checkRuns[0]?.summary).not.toContain("push");
    // Where a push reviews (`trigger: auto`), it says to push.
    const auto = harness({ repoConfig: "review:\n  trigger: auto\n" });
    await prepare(auto.withSpend(), job(), EXECUTION, settings());
    expect([...auto.comments.values()][0]?.body).toContain("then push or comment");
  });

  it("tells a draft's author to comment, not to push or to wait (NIC-2113)", async () => {
    for (const trigger of ["auto", "command"]) {
      for (const draft of [true, false]) {
        const h = harness({ pr: { draft }, repoConfig: `review:\n  trigger: ${trigger}\n` });
        await prepare(
          h.withSpend(),
          job({ requested: "review", actor: "lead" }),
          EXECUTION,
          settings(),
        );
        expect(h.turnedAway).toEqual(["credentials_required"]);
        const body = [...h.comments.values()][0]?.body;
        const check = h.checkRuns[0]?.summary;
        if (draft) {
          expect(body).toMatch(/Add one of these, then comment `@[\w-]+ review`:/);
          expect(check).toMatch(/how to add one\. Then comment `@[\w-]+ review`\.$/);
        } else if (trigger === "auto") {
          expect(body).toMatch(/Add one of these, then push or comment `@[\w-]+ review`:/);
          expect(check).toMatch(/Then push, or comment `@[\w-]+ review`\.$/);
        } else {
          expect(body).toContain("Add one of these, and LGTMoose queues a review once you have:");
          expect(check).toMatch(/A review is queued once they have\.$/);
        }
      }
    }
  });

  it("keeps the label run a push carried, as its trigger let it through", async () => {
    // `on_push: manual` after a review: the push alone waits, but it carries the label someone
    // added (NIC-1204), whose run's gate lets it through.
    const carried = harness({
      pr: { labels: ["lgtmoose:review"] },
      lastReviewedSha: "c".repeat(40),
      repoConfig: "review:\n  trigger: label\n  on_push: manual\n",
    });
    await prepare(
      carried.withSpend(),
      job({ actor: "dev", carriedLabels: [{ label: "lgtmoose:review", actor: "lead" }] }),
      EXECUTION,
      settings(),
    );
    expect(carried.turnedAway).toEqual(["credentials_required"]);
    expect(carried.turnedAwayJobs).toEqual([{ kind: "pr_labeled", actor: "lead" }]);
  });

  it("gates a label a credentials wait carried as a label run, and runs a command it carried", async () => {
    // Paused after the dispatcher started it unmarked, trigger auto: the carried label is a
    // label run of its own, which labels don't start here. Nothing reviews.
    const carried = harness({
      pr: { labels: ["lgtmoose:review"] },
      repoConfig: "review:\n  trigger: auto\n",
      paused: true,
    });
    await prepare(
      carried.withSpend(),
      job({
        kind: "pr_labeled",
        actor: "dev",
        labelGone: true,
        carriedLabels: [{ label: "lgtmoose:review", actor: "lead" }],
      }),
      EXECUTION,
      settings(),
    );
    expect(carried.turnedAway).toEqual(["trigger"]);
    expect(carried.turnedAwayJobs).toEqual([]);
    expect(carried.checkRuns[0]?.title).toBe("Automatic reviews are paused");
    // A `review` command it carried runs, as on a paused PR (turned away here only for the
    // author's credentials).
    const asked = harness({
      pr: { labels: [] },
      repoConfig: "review:\n  trigger: label\n",
      paused: true,
    });
    await prepare(
      asked.withSpend(),
      job({ kind: "pr_labeled", actor: "lead", labelGone: true, requested: "review" }),
      EXECUTION,
      settings(),
    );
    expect(asked.turnedAway).toEqual(["credentials_required"]);
    expect(asked.turnedAwayJobs).toEqual([
      { kind: "pr_updated", requested: "review", actor: "lead" },
    ]);
  });

  it("keeps a turned-away run's job, so the review queued once they store one is the same", async () => {
    const full = harness();
    await prepare(
      full.withSpend(),
      job({ requested: "full_review", actor: "lead" }),
      EXECUTION,
      settings(),
    );
    expect(full.turnedAway).toEqual(["credentials_required"]);
    expect(full.turnedAwayJobs).toEqual([
      { kind: "pr_updated", requested: "full_review", actor: "lead" },
    ]);
    const push = harness();
    await prepare(push.withSpend(), job(), EXECUTION, settings());
    expect(push.turnedAwayJobs).toEqual([{ kind: "pr_updated" }]);
  });

  it("edits the same comment on the next push", async () => {
    const h = harness();
    await prepare(h.deps, job(), EXECUTION, settings());
    await prepare(h.deps, job(), EXECUTION, settings());
    expect(h.comments.size).toBe(1);
    expect(h.commentWrites).toEqual([
      { id: 100, created: true },
      { id: 100, created: false },
    ]);
    expect(h.turnedAway).toEqual(["credentials_required", "credentials_required"]);
  });

  it("reviews on the shared providers with whenMissing notify, and posts the notice", async () => {
    const h = harness();
    const config = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenMissing: "notify" },
    });
    const output = await prepare(h.deps, job(), EXECUTION, settings(config));
    expect(output.superseded).toBe(false);
    expect(output.batches.length).toBeGreaterThan(0);
    expect(output.batches.every((batch) => batch.person === undefined)).toBe(true);
    expect(h.clones.count).toBe(1);
    expect(h.turnedAway).toEqual([]);
    expect(h.checkRuns).toEqual([]);
    expect([...h.comments.values()].map((c) => c.body)).toEqual([
      expect.stringContaining(
        "will review this pull request on the deployment's shared credentials",
      ),
    ]);
  });

  it("reviews on the shared providers with an owner's whenMissing override (NIC-1470)", async () => {
    // The deploy file blocks; the runtime settings say notify, and the control task puts that
    // in the chain config prepare reads (`chainWith`).
    const runtime = runtimeWithOverrides(
      readRuntimeFile(
        { LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(PERSONAL) },
        RUNTIME_READS.control,
      ),
      { "access.whenMissing": "notify" },
    );
    const h = harness();
    const output = await prepare(h.deps, job(), EXECUTION, settings(chainWith(PERSONAL, runtime)));
    expect(output.superseded).toBe(false);
    expect(h.turnedAway).toEqual([]);
    expect(h.clones.count).toBe(1);
    // Without the override, the file's block turns it away.
    const blocked = harness();
    await prepare(blocked.deps, job(), EXECUTION, settings(PERSONAL));
    expect(blocked.turnedAway).toEqual(["credentials_required"]);
  });

  it("skips a bot's or a fork's PR quietly, and its replies, so none is asked for again", async () => {
    const reply: PendingReply = {
      id: "r1",
      findingId: "f1",
      commentId: 56,
      author: "reviewer",
      body: "Fixed?",
      attempts: 0,
    };
    for (const pr of [{ authorType: "bot" as const }, { fromFork: true }]) {
      const h = harness({ pr, replies: [reply] });
      const output = await prepare(h.withSpend(), job(), EXECUTION, settings());
      expect(output.superseded).toBe(true);
      expect(h.turnedAway).toEqual(["bot_or_fork"]);
      expect(h.finished).toEqual(new Map([["r1", "skipped"]]));
      expect(h.checkRuns).toEqual([]);
      expect(h.comments.size).toBe(0);
      expect(h.clones.count).toBe(0);
      expect(h.spendCalls).toEqual([]);
      expect(h.lookups).toEqual([]);
    }
    // Where its trigger would wait (no review label yet): skipped before the trigger, so no
    // check run asks for a label or a command that would never review it.
    for (const pr of [{ authorType: "bot" as const }, { fromFork: true }]) {
      const h = harness({ pr, repoConfig: "review:\n  trigger: label\n" });
      await prepare(h.withSpend(), job(), EXECUTION, settings());
      expect(h.turnedAway).toEqual(["bot_or_fork"]);
      expect(h.checkRuns).toEqual([]);
    }
  });

  it("reviews on the author's credential when they stored one", async () => {
    const h = harness({ stored: ["codex"] });
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output.superseded).toBe(false);
    expect(output.batches.length).toBeGreaterThan(0);
    // Only the provider they stored, and the batches wait for it rather than use bedrock.
    for (const batch of output.batches) {
      expect(batch.person).toEqual({
        userId: AUTHOR_ID,
        providers: ["codex"],
        waitWhenLimited: true,
      });
    }
    expect(h.comments.size).toBe(0);
    expect(h.checkRuns).toEqual([]);
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}");
    expect(manifest.authorOnly).toEqual({
      author: "dev",
      batches: output.batches.map((batch) => batch.index),
      // The verifier runs on the same person's credentials (`planVerification`).
      person: { userId: AUTHOR_ID, providers: ["codex"], waitWhenLimited: true },
      // Out of what the review batches left of the run's personal event budget.
      personalEventsLeft: PERSON_EVENT_BUDGET - output.batches.length * personWaitEvents(1),
    });
  });

  it("runs the verification plan last on the author's credentials, once, or not at all (NIC-1242)", async () => {
    // The repository opts in at the base.
    await git(work, "checkout", "--quiet", "main");
    baseSha = await commit({ ".lgtmoose.yaml": "verify_plan:\n  enabled: true\n" }, "opt in");
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    headSha = await git(work, "rev-parse", "HEAD");
    const manifestOf = (h: ReturnType<typeof harness>) =>
      JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;

    // Under whenLimited shared, the verifier isn't kept off the shared providers, so nothing is
    // kept back for it: the plan runs, trying the author's credential once and never waiting.
    // It's not author-only (`authorOnly`), so the shared providers may take it.
    const shared = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "shared" },
    });
    const free = harness({ stored: ["claude"] });
    const fits = await prepare(free.deps, job(), EXECUTION, settings(shared));
    const index = manifestOf(free).verifyPlan?.index;
    expect(index).toBeDefined();
    expect(fits.batches.find((batch) => batch.index === index)?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude"],
      waitWhenLimited: false,
      moveOnWhenLimited: true,
      onePass: true,
    });
    expect(manifestOf(free).authorOnly?.batches ?? []).not.toContain(index);

    // Waiting on the author, with room after what the verifier may spend of what the review
    // leaves (NIC-1714): the plan tries the author's credential once, never waiting, and only
    // the author's credentials may run it. Without room it's dropped (`planPersonalBatch`).
    const waits = harness({ stored: ["codex"] });
    const planned = await prepare(waits.deps, job(), EXECUTION, settings());
    const manifest = manifestOf(waits);
    const planIndex = manifest.verifyPlan?.index;
    expect(planIndex).toBeDefined();
    // The base's config here leaves the walkthrough on (NIC-1641): it fits after the plan.
    const walkIndex = manifest.walkthrough?.index;
    expect(walkIndex).toBeDefined();
    const reviews = planned.batches.filter(
      (batch) => batch.index !== planIndex && batch.index !== walkIndex,
    );
    expect(reviews.length).toBeGreaterThan(0);
    expect(reviews.every((batch) => batch.person?.onePass !== true)).toBe(true);
    expect(planned.batches.find((batch) => batch.index === planIndex)?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["codex"],
      waitWhenLimited: true,
      onePass: true,
    });
    expect(manifest.authorOnly?.batches).toEqual(planned.batches.map((batch) => batch.index));
    expect(manifest.authorOnly?.personalEventsLeft).toBe(
      PERSON_EVENT_BUDGET - reviews.length * personWaitEvents(1) - 2 * personChainEvents(1),
    );
    expect(waits.logs.map((log) => log.message)).not.toContain(
      "verification plan left out: no room on the author's credentials",
    );
  });

  it("runs the walkthrough last on the author's credentials, once, or not at all (NIC-1641)", async () => {
    const manifestOf = (h: ReturnType<typeof harness>) =>
      JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    // Off at the base, as in the other tests here: none.
    const off = harness({ stored: ["claude"] });
    await prepare(off.deps, job(), EXECUTION, settings());
    expect(manifestOf(off).walkthrough).toBeUndefined();
    // The base turns it on.
    await git(work, "checkout", "--quiet", "main");
    baseSha = await commit({ ".lgtmoose.yaml": "walkthrough:\n  enabled: true\n" }, "turn on");
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    headSha = await git(work, "rev-parse", "HEAD");

    // As the plan: the author's credential once, never waiting, and the shared providers after.
    const shared = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "shared" },
    });
    const free = harness({ stored: ["claude"] });
    const fits = await prepare(free.deps, job(), EXECUTION, settings(shared));
    const index = manifestOf(free).walkthrough?.index;
    expect(index).toBe(Math.max(...fits.batches.map((batch) => batch.index)));
    expect(fits.batches.find((batch) => batch.index === index)?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude"],
      waitWhenLimited: false,
      moveOnWhenLimited: true,
      onePass: true,
    });
    expect(manifestOf(free).authorOnly?.batches ?? []).not.toContain(index);

    // Waiting on the author, a review that leaves room (NIC-1714): the walkthrough runs on the
    // author's credentials once, never waiting, and only they may run it. Without room it's
    // dropped quietly, never moved to the shared providers (`planPersonalBatch`).
    const waits = harness({ stored: ["codex"] });
    const walked = await prepare(waits.deps, job(), EXECUTION, settings());
    const walkIndex = manifestOf(waits).walkthrough?.index;
    expect(walkIndex).toBe(Math.max(...walked.batches.map((batch) => batch.index)));
    const reviews = walked.batches.filter((batch) => batch.index !== walkIndex);
    expect(reviews.every((batch) => batch.person?.onePass !== true)).toBe(true);
    expect(walked.batches.find((batch) => batch.index === walkIndex)?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["codex"],
      waitWhenLimited: true,
      onePass: true,
    });
    expect(manifestOf(waits).authorOnly?.batches).toContain(walkIndex);
    expect(manifestOf(waits).authorOnly?.personalEventsLeft).toBe(
      PERSON_EVENT_BUDGET - reviews.length * personWaitEvents(1) - personChainEvents(1),
    );
    expect(waits.logs.map((log) => log.message)).not.toContain(
      "walkthrough left out: no room on the author's credentials",
    );
  });

  it("doesn't settle a plan and walkthrough reserved, then dropped for the author's budget (NIC-1671)", async () => {
    await git(work, "checkout", "--quiet", "main");
    baseSha = await commit(
      { ".lgtmoose.yaml": "verify_plan:\n  enabled: true\nwalkthrough:\n  enabled: true\n" },
      "turn both on",
    );
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    // Three batches' worth of changes: the verifier may then spend all the review leaves.
    const lines = Array.from({ length: 1500 }, (_, n) => `export const value${n} = ${n} * 2;`);
    headSha = await commit(
      Object.fromEntries(
        ["a", "b", "c", "d"].map((name) => [`src/${name}/big.ts`, `${lines.join("\n")}\n`]),
      ),
      "big",
    );
    const h = harness({ stored: ["codex"] });
    const row = { costUsd: 0, batches: 0, dispatched: [] as DispatchedBatch[] };
    let settleFacts: unknown;
    const settled: number[] = [];
    const snapshot = {
      prDayRuns: 0,
      prDayUsd: 0,
      repoMonthUsd: 0,
      monthUsd: 0,
      averageBatchUsd: undefined,
    };
    const store = {
      snapshot: async () => snapshot,
      reserve: async (_run, _target, _now, decide) => {
        const decision = decide(snapshot);
        Object.assign(row, decision);
        return { snapshot, decision };
      },
      recordFacts: async (_run, dispatched, facts) => {
        expect(dispatched.map((b) => b.index)).toEqual(row.dispatched.map((b) => b.index));
        settleFacts = facts;
      },
      unsettled: async () => [{ runId: runId(1), ...row, settleFacts }],
      settle: async (_run, costUsd) => void settled.push(costUsd),
    } as Partial<SpendStore> as SpendStore;
    const budgets = budgetsSchema.parse({});
    const output = await prepare(
      { ...h.deps, spend: { store, budgets } },
      job(),
      EXECUTION,
      settings(),
    );
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    expect(manifest.verifyPlanSkipped).toBe("author_budget");
    expect(manifest.walkthrough).toBeUndefined();
    // The spend plan kept both, so the reservation lists them, after the batches that run.
    const ran = output.batches.map((batch) => batch.index);
    const leftOut = row.dispatched.map((batch) => batch.index).filter((i) => !ran.includes(i));
    expect(leftOut).toHaveLength(2);
    expect(manifest.authorBudgetLeftOut).toEqual(leftOut);

    // Post never ran. The author's plan paid for every batch that did, so there's nothing to count.
    // Told by the ledger row: the reconciler may not read the manifest (NIC-2472).
    await settleStaleSpend(
      { store, budgets },
      {
        getText: async (key) => {
          if (key === runKeys(runId(1)).prepared) throw new Error("AccessDenied");
          return h.objects.get(key);
        },
      },
      new Date(),
      () => undefined,
      0,
    );
    expect(settled).toEqual([0]);
  });

  it("asks the planner for scenarios only when the deployment lets the repository run verify runs (NIC-1356)", async () => {
    // The base opts in to the plan and has a verify: block.
    await git(work, "checkout", "--quiet", "main");
    baseSha = await commit(
      {
        ".lgtmoose.yaml": [
          "verify_plan:",
          "  enabled: true",
          "verify:",
          "  image: node24",
          "  start: [pnpm dev]",
          "  ready: { port: 3000 }",
          "  environment: staging",
          "  branches: [main]",
          "",
        ].join("\n"),
      },
      "opt in with a verify block",
    );
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    headSha = await git(work, "rev-parse", "HEAD");
    const shared = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "shared" },
    });
    const plannerInput = async (
      verifyRuns: PrepareSettings["verifyRuns"],
      verifyLoginNames?: (repo: string, environment: string) => Promise<string[]>,
    ) => {
      const h = harness({ stored: ["claude"] });
      await prepare(
        verifyLoginNames === undefined ? h.deps : { ...h.deps, verifyLoginNames },
        job(),
        EXECUTION,
        settings(shared, verifyRuns === undefined ? {} : { verifyRuns }),
      );
      const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
      const index = manifest.verifyPlan?.index;
      expect(index).toBeDefined();
      return JSON.parse(h.objects.get(runKeys(runId(1)).batchInput(index ?? -1)) ?? "{}") as {
        prompt: string;
        loginNames?: string[];
        appLoginNames?: Record<string, string[]>;
      };
    };
    const plannerPrompt = async (verifyRuns: PrepareSettings["verifyRuns"]) =>
      String((await plannerInput(verifyRuns)).prompt);
    const asks = "# Scenarios for verify runs";

    // Verify runs off: the plan as before verify scenarios existed.
    expect(await plannerPrompt(undefined)).not.toContain(asks);
    // On, but the repository isn't in verify.repos.
    expect(await plannerPrompt({ repos: ["acme/web"], hosts: [], images: [] })).not.toContain(asks);
    // On and listed, read from the control task's environment as the stack sets it (any case).
    const listed = readReviewSettings({ [VERIFY_RUNS_ENV]: "acme/web,Acme/App;" }).verifyRuns;
    expect(listed).toEqual({ repos: ["acme/web", "acme/app"], hosts: [], images: [] });
    expect(await plannerPrompt(listed)).toContain(asks);
    // The environment's sign-in names (NIC-1874): in the prompt, and in the batch for screening.
    const asked: string[] = [];
    const signIn = await plannerInput(listed, async (repoName, environment) => {
      asked.push(`${repoName} ${environment}`);
      return ["VERIFY_LOGIN_EMAIL"];
    });
    expect(asked).toEqual(["acme/app staging"]);
    expect(signIn.loginNames).toEqual(["VERIFY_LOGIN_EMAIL"]);
    expect(signIn.prompt).toContain("# Signing in");
    expect((await plannerInput(listed)).loginNames).toBeUndefined();

    // With verify.apps (NIC-1885): each app's environment's names, in the batch by app.
    await git(work, "checkout", "--quiet", "main");
    baseSha = await commit(
      {
        ".lgtmoose.yaml": [
          "verify_plan:",
          "  enabled: true",
          "verify:",
          "  image: node24",
          "  branches: [main]",
          "  apps:",
          "    - name: web",
          '      paths: ["apps/web/**"]',
          "      start: [pnpm dev]",
          "      ready: { port: 3000 }",
          "      environment: staging",
          "    - name: api",
          '      paths: ["apps/api/**"]',
          "      start: [pnpm api]",
          "      ready: { port: 8080 }",
          "      environment: qa",
          "",
        ].join("\n"),
      },
      "verify two apps",
    );
    await git(work, "checkout", "--quiet", "feature");
    await git(work, "rebase", "--quiet", "main");
    await git(work, "push", "--quiet", "--force", "--all", "origin");
    headSha = await git(work, "rev-parse", "HEAD");
    const byApp = await plannerInput(listed, async (_repoName, environment) =>
      environment === "staging" ? ["VERIFY_LOGIN_EMAIL"] : [],
    );
    expect(byApp.appLoginNames).toEqual({ web: ["VERIFY_LOGIN_EMAIL"] });
    expect(byApp.loginNames).toBeUndefined();
    expect(byApp.prompt).toContain("sign-in variables: `VERIFY_LOGIN_EMAIL`");
    expect((await plannerInput(listed)).appLoginNames).toBeUndefined();
  });

  it("under whenLimited wait, keeps the author's stored list so the verifier waits on its own", async () => {
    const wait = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "wait" },
      roles: { reviewer: "claude", verifier: "codex" },
    });
    const h = harness({ stored: ["codex", "claude"] });
    await prepare(h.deps, job(), EXECUTION, settings(wait));
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    // How later steps tell our own comments: only the App's bot can post under it.
    expect(manifest.review.ownLogin).toBe("moose-bot[bot]");
    // The batches wait on the reviewer's alone; the author stored both.
    expect(manifest.authorOnly?.person?.providers).toEqual(["claude"]);
    expect(manifest.authorOnly?.stored).toEqual(["claude", "codex"]);
    // The verifier waits on the verifier's.
    expect(verifierPerson(manifest.authorOnly, wait)).toEqual({
      ...manifest.authorOnly?.person,
      providers: ["codex"],
    });
    // Only the reviewer's stored: the verifier waits on that.
    const one = harness({ stored: ["claude"] });
    await prepare(one.deps, job(), EXECUTION, settings(wait));
    const only = JSON.parse(one.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    expect(verifierPerson(only.authorOnly, wait)?.providers).toEqual(["claude"]);
    // Without "wait", no list: the verifier uses the run's person.
    const next = harness({ stored: ["codex", "claude"] });
    await prepare(next.deps, job(), EXECUTION, settings());
    const plain = JSON.parse(next.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    expect(plain.authorOnly?.stored).toBeUndefined();
    expect(verifierPerson(plain.authorOnly, PERSONAL)).toEqual(plain.authorOnly?.person);
  });

  it("gives an author with several accounts that many more tries, and the verifier its own provider's (NIC-2618)", async () => {
    const accounts = { claude: 3, codex: 2 };
    const h = harness({ stored: ["codex", "claude"], accounts });
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output.batches[0]?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude", "codex"],
      waitWhenLimited: true,
      extraTries: 3,
    });
    // Under "wait", only the provider waited on; the verifier waits on another.
    const wait = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "wait" },
      roles: { reviewer: "claude", verifier: "codex" },
    });
    const one = harness({ stored: ["codex", "claude"], accounts });
    const waited = await prepare(one.deps, job(), EXECUTION, settings(wait));
    expect(waited.batches[0]?.person).toMatchObject({ providers: ["claude"], extraTries: 2 });
    const manifest = JSON.parse(one.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    expect(verifierPerson(manifest.authorOnly, wait)).toMatchObject({
      providers: ["codex"],
      extraTries: 1,
    });
    // They can't be counted: the plan of one account, never a run that fails.
    const failing = harness({ stored: ["claude"], accounts: "fails" });
    const plain = await prepare(failing.deps, job(), EXECUTION, settings());
    expect(plain.batches[0]?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude"],
      waitWhenLimited: true,
    });
  });

  it("names the stored providers in config order, and only the first with whenLimited wait", async () => {
    const both = harness({ stored: ["codex", "claude"] });
    const output = await prepare(both.deps, job(), EXECUTION, settings());
    expect(output.batches[0]?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude", "codex"],
      waitWhenLimited: true,
    });
    const wait = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "wait" },
    });
    const one = harness({ stored: ["codex", "claude"] });
    const waited = await prepare(one.deps, job(), EXECUTION, settings(wait));
    // And a limit waits on that one (`stayWhenLimited`), as `personalChainOf` says.
    expect(waited.batches[0]?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude"],
      waitWhenLimited: true,
      stayWhenLimited: true,
    });
    // `roles.reviewer` names the one waited on, when the author stored it.
    const reviewerFirst = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "wait" },
      roles: { reviewer: "codex" },
    });
    const theirs = harness({ stored: ["codex", "claude"] });
    const chosen = await prepare(theirs.deps, job(), EXECUTION, settings(reviewerFirst));
    expect(chosen.batches[0]?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["codex"],
      waitWhenLimited: true,
      stayWhenLimited: true,
    });
    // A lookup that failed: which is first isn't known, so every one, none stayed on.
    const unknown = harness({ stored: "fails" });
    const tried = await prepare(unknown.deps, job(), EXECUTION, settings(wait));
    expect(tried.batches[0]?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude", "codex"],
      waitWhenLimited: true,
    });
  });

  it("keeps the author's chain when all of it is cooling down, so the batches wait for it", async () => {
    const h = harness({
      stored: ["claude"],
      cooling: [`person:${AUTHOR_ID}:claude`, `person:${AUTHOR_ID}:codex`],
    });
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output.superseded).toBe(false);
    expect(output.batches.length).toBeGreaterThan(0);
    for (const batch of output.batches) {
      expect(batch.person).toEqual({
        userId: AUTHOR_ID,
        providers: ["claude"],
        waitWhenLimited: true,
      });
    }
    expect(h.logs.map((log) => log.message)).toContain(
      "personal credentials cooling down: the broker answers for them",
    );
  });

  it("moves to the shared providers, cooling down, only with whenLimited shared", async () => {
    const shared = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenLimited: "shared" },
    });
    // Their credential first, then the shared providers (no wait), never author-only.
    const free = harness({ stored: ["claude"] });
    const named = await prepare(free.deps, job(), EXECUTION, settings(shared));
    expect(named.batches[0]?.person).toEqual({
      userId: AUTHOR_ID,
      providers: ["claude"],
      waitWhenLimited: false,
      moveOnWhenLimited: true,
    });
    // With two of theirs stored, a limit on the first still goes to the shared providers.
    const two = harness({ stored: ["claude", "codex"] });
    const both = await prepare(two.deps, job(), EXECUTION, settings(shared));
    expect(both.batches.every((batch) => batch.person?.moveOnWhenLimited === true)).toBe(true);
    expect(both.batches[0]?.person?.providers).toEqual(["claude", "codex"]);
    // A failed lookup under "shared" tries every personal provider, and moves on all the same.
    const lookupFailed = harness({ stored: "fails" });
    const unknown = await prepare(lookupFailed.deps, job(), EXECUTION, settings(shared));
    expect(unknown.batches.length).toBeGreaterThan(0);
    expect(
      unknown.batches.every(
        (batch) =>
          batch.person?.moveOnWhenLimited === true && batch.person.waitWhenLimited === false,
      ),
    ).toBe(true);
    // Not under the other policies.
    const waits = harness({ stored: ["claude"] });
    const next = await prepare(waits.deps, job(), EXECUTION, settings());
    expect(next.batches[0]?.person).not.toHaveProperty("moveOnWhenLimited");
    // Cooling down: prepare leaves the chain as it is, and the broker answers for the cooled
    // credential, so the batch moves to the shared providers there (`notCoolingDown`).
    const h = harness({ stored: ["claude"], cooling: [`person:${AUTHOR_ID}:claude`] });
    const output = await prepare(h.deps, job(), EXECUTION, settings(shared));
    expect(output.batches.length).toBeGreaterThan(0);
    expect(output.batches.map((batch) => batch.person)).toEqual(
      output.batches.map(() => named.batches[0]?.person),
    );
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}");
    expect(manifest.authorOnly).toBeUndefined();
  });

  it("falls back to the broker's lookup, with no notice, when the lookup fails", async () => {
    const h = harness({ stored: "fails" });
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output.superseded).toBe(false);
    expect(output.batches.every((batch) => batch.person?.userId === AUTHOR_ID)).toBe(true);
    expect(h.turnedAway).toEqual([]);
    expect(h.comments.size).toBe(0);
    expect(h.checkRuns).toEqual([]);
    expect(h.logs.map((log) => log.message)).toContain(
      "author credentials not looked up: going on as if unknown",
    );
    // Still never the shared providers (next-personal), and the manifest says the lookup failed,
    // for the post step to explain a wait on the author.
    expect(output.batches.every((batch) => batch.person?.waitWhenLimited === true)).toBe(true);
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    expect(manifest.authorOnly).toMatchObject({ author: "dev", unchecked: true });
    // A lookup that worked records nothing of the kind.
    const known = harness({ stored: ["claude"] });
    await prepare(known.deps, job(), EXECUTION, settings());
    const knownManifest = JSON.parse(
      known.objects.get(runKeys(runId(1)).prepared) ?? "{}",
    ) as RunManifest;
    expect(knownManifest.authorOnly).toBeDefined();
    expect(knownManifest.authorOnly).not.toHaveProperty("unchecked");
  });

  it("turns away all the same when GitHub refuses the check run and the notice", async () => {
    const h = harness({ postsFail: true });
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output).toEqual({ runId: runId(1), superseded: true, batches: [] });
    expect(h.turnedAway).toEqual(["credentials_required"]);
    expect(h.logs.map((log) => log.message)).toEqual(
      expect.arrayContaining(["credentials check run not posted", "credentials notice not posted"]),
    );
  });

  it("reviews all the same with whenMissing notify when GitHub refuses the notice", async () => {
    const h = harness({ postsFail: true });
    const config = accessConfig({
      providers: [claude, codex, bedrock],
      access: { whenMissing: "notify" },
    });
    const output = await prepare(h.deps, job(), EXECUTION, settings(config));
    expect(output.superseded).toBe(false);
    expect(output.batches.length).toBeGreaterThan(0);
    expect(h.logs.map((log) => log.message)).toContain("credentials notice not posted");
  });

  it("runs someone else's reply on the author's credentials", async () => {
    const finding: FindingRecord = {
      id: "f1",
      fingerprint: "fp",
      ruleCategory: "correctness",
      severity: "should_fix",
      path: "src/total.ts",
      line: 1,
      startLine: undefined,
      side: "RIGHT",
      title: "Total",
      body: "It's wrong.",
      raisedAtSha: headSha,
      status: "open",
      githubCommentId: 55,
      basePath: undefined,
    };
    const reply: PendingReply = {
      id: "r1",
      findingId: "f1",
      commentId: 56,
      author: "reviewer",
      body: "Fixed?",
      attempts: 0,
    };
    const h = harness({ stored: ["claude"], replies: [reply], findings: [finding] });
    const output = await prepare(
      h.deps,
      job(),
      EXECUTION,
      settings(PERSONAL, { maxReplyJudgements: 5 }),
    );
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as {
      judgements?: { index: number }[];
    };
    const judge = manifest.judgements?.[0]?.index;
    expect(judge).toBeDefined();
    expect(output.batches.find((batch) => batch.index === judge)).toEqual({
      index: judge,
      person: { userId: AUTHOR_ID, providers: ["claude"], waitWhenLimited: true },
    });
  });

  it("records that it takes the replies before it takes them and the explains (NIC-1288)", async () => {
    // From the record on, the dispatcher answers a later reply beside the run: recorded after
    // the take, one that arrived between them would wait for the reconciler. The explains are
    // taken with the replies, not after the review is prepared.
    const h = harness({ stored: ["claude"], replies: [] });
    await prepare(
      h.deps,
      job(),
      EXECUTION,
      settings(PERSONAL, { maxReplyJudgements: 5, maxExplanations: 5 }),
    );
    expect(h.takes).toEqual(["taking", "reply", "explain", "plan"]);
    // A run for `verify-plan` (NIC-1284) takes none, and records none.
    const plan = harness({ stored: ["claude"], replies: [] });
    await prepare(
      plan.deps,
      job({ requested: "verify_plan" }),
      EXECUTION,
      settings(PERSONAL, { maxReplyJudgements: 5, maxExplanations: 5 }),
    );
    expect(plan.takes).toEqual(["plan"]);
  });

  it("keeps the deprecated personalCredentials.claude as it was: no lookup, no gate, no notice", async () => {
    const legacy = accessConfig({ providers: [bedrock], personalCredentials: { claude: true } });
    const h = harness();
    const output = await prepare(h.deps, job(), EXECUTION, settings(legacy));
    expect(output.superseded).toBe(false);
    expect(output.batches.length).toBeGreaterThan(0);
    for (const batch of output.batches) {
      // Its one provider, falling back to the shared ones when limited.
      expect(batch.person).toEqual({
        userId: AUTHOR_ID,
        providers: ["claude-personal"],
        waitWhenLimited: false,
        moveOnWhenLimited: true,
      });
    }
    expect(h.lookups).toEqual([]);
    expect(h.comments.size).toBe(0);
    expect(h.checkRuns).toEqual([]);
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}");
    expect(manifest.authorOnly).toBeUndefined();
    expect(manifest.credentialsNotice).toBeUndefined();
    // Cooling down: the batches keep it, and the broker's `limited` answer sends them on to the
    // shared providers at once (`moveOnWhenLimited`), as within a run.
    const cooling = harness({ cooling: [`person:${AUTHOR_ID}`] });
    const cooled = await prepare(cooling.deps, job(), EXECUTION, settings(legacy));
    expect(cooled.batches.length).toBeGreaterThan(0);
    expect(cooled.batches.every((batch) => batch.person?.moveOnWhenLimited === true)).toBe(true);
    // A bot's PR is still reviewed, on the providers.
    const bot = harness({ pr: { authorType: "bot" } });
    const botRun = await prepare(bot.deps, job(), EXECUTION, settings(legacy));
    expect(botRun.superseded).toBe(false);
    expect(botRun.batches.every((batch) => batch.person === undefined)).toBe(true);
  });

  it("leaves the notice out of a run on a PR that never got one: post lists no comments for it", async () => {
    const h = harness({ stored: ["claude"] });
    await prepare(h.deps, job(), EXECUTION, settings());
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}");
    expect(manifest.credentialsNotice).toBeUndefined();
    expect(manifest.authorOnly).toBeDefined();
  });

  it("counts a resumed batch's attempts for the notice", async () => {
    // An earlier run of this head reviewed a batch on the author's credential and was stopped
    // before it posted; this run resumes its work.
    const first = harness({ stored: ["claude"] });
    const ran = await prepare(first.deps, job(), EXECUTION, settings());
    const index = ran.batches[0]!.index;
    const objects = new Map<string, string>();
    // Its batches recorded their first shared attempt at 4: personal positions run below it.
    const earlier = JSON.parse(first.objects.get(runKeys(runId(1)).prepared)!) as RunManifest;
    objects.set(runKeys(runId(9)).prepared, JSON.stringify({ ...earlier, firstShared: 4 }));
    objects.set(
      runKeys(runId(9)).batchOutput(index),
      JSON.stringify({ version: 1, index, findings: [], transcriptKeys: [] }),
    );
    // On its fourth personal provider: read only by that run's own `firstShared`.
    const attempt = {
      position: 3,
      credential: { kind: "person" as const, userId: AUTHOR_ID, providerId: "claude" },
      outcome: "reviewed" as const,
      reason: "",
      at: new Date().toISOString(),
    };
    objects.set(runKeys(runId(9)).batchAttempt(index, 3), JSON.stringify(attempt));
    // One that went by other rules is read again, so its attempts aren't this run's (NIC-2594).
    const other = {
      ...earlier,
      review: { ...earlier.review, pr: { ...earlier.review.pr, baseRef: "next" } },
    };
    const otherObjects = new Map(objects).set(runKeys(runId(9)).prepared, JSON.stringify(other));
    const apart = harness({ stored: ["claude"], objects: otherObjects, unposted: [runId(9)] });
    await prepare(apart.deps, job(), EXECUTION, settings());
    const alone = JSON.parse(apart.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    expect(alone.resumedFrom).toBeUndefined();
    const noticed = { ...alone, credentialsNotice: { author: "dev" } };
    expect(await resumedAttempts(apart.deps, runId(1), noticed)).toEqual([]);
    const later = harness({ stored: ["claude"], objects, unposted: [runId(9)] });
    await prepare(later.deps, job(), EXECUTION, settings());
    const manifest = JSON.parse(later.objects.get(runKeys(runId(1)).prepared) ?? "{}");
    expect(manifest.resumedFrom).toEqual([{ runId: runId(9), index, firstShared: 4 }]);
    // The post step reads them, only for a PR with a notice.
    expect(await resumedAttempts(later.deps, runId(1), manifest)).toEqual([]);
    const withNotice = { ...manifest, credentialsNotice: { author: "dev" } };
    expect(await resumedAttempts(later.deps, runId(1), withNotice)).toEqual([
      expect.objectContaining({
        outcome: "reviewed",
        credential: expect.objectContaining({ kind: "person" }),
      }),
    ]);
  });

  it("says in the notice once a later run reviewed on the author's credential", async () => {
    const h = harness();
    await prepare(h.deps, job(), EXECUTION, settings());
    expect(JSON.parse(h.objects.get(credentialsNoticeKey("acme/app", 12)) ?? "{}")).toEqual({
      commentId: 100,
    });
    // The same bucket: the turned-away run's record of its notice is there.
    const later = harness({ stored: ["claude"], objects: new Map(h.objects) });
    await prepare(later.deps, job(), EXECUTION, settings());
    const manifest = JSON.parse(later.objects.get(runKeys(runId(1)).prepared) ?? "{}");
    expect(manifest.credentialsNotice).toEqual({ author: "dev" });
    const reviewedOnTheirs = [
      {
        position: 0,
        credential: { kind: "person" as const, userId: AUTHOR_ID },
        outcome: "reviewed" as const,
        reason: "",
        at: new Date().toISOString(),
      },
    ];
    // Where the comment isn't found (shadow mode, say): nothing said, so the record stays.
    const missing = harness({ objects: new Map(h.objects) });
    await noteCredentialsAdded(missing.deps, runId(2), manifest, reviewedOnTheirs);
    expect(missing.objects.get(credentialsNoticeKey("acme/app", 12))).toBe(
      JSON.stringify({ commentId: 100 }),
    );
    // The post step: the first harness's PR has the notice.
    await noteCredentialsAdded(h.deps, runId(2), manifest, [
      {
        position: 0,
        credential: { kind: "person", userId: AUTHOR_ID },
        outcome: "reviewed",
        reason: "",
        at: new Date().toISOString(),
      },
    ]);
    expect([...h.comments.values()][0]?.body).toContain(
      "**Credentials added.** LGTMoose reviewed this pull request on @dev's own credentials.",
    );
    // The record is marked done, so a later run skips the comment lookup.
    expect(h.objects.get(credentialsNoticeKey("acme/app", 12))).toBe(
      JSON.stringify({ done: true }),
    );
    const after = harness({ stored: ["claude"], objects: new Map(h.objects) });
    await prepare(after.deps, job(), EXECUTION, settings());
    const next = JSON.parse(after.objects.get(runKeys(runId(1)).prepared) ?? "{}");
    expect(next.credentialsNotice).toBeUndefined();
  });
});

describe("a run queued before its repository was renamed (NIC-2510)", () => {
  it("finds the pull request by the repository's ID, and goes by the name it's recorded under", async () => {
    const h = harness();
    const startRun = h.deps.runs.startRun.bind(h.deps.runs);
    // The record moved with the rename: only a job with the ID finds it.
    h.deps.runs.startRun = async (input) => ({
      ...(await startRun(input)),
      repo: input.githubRepoId === 71 ? "Acme/Renamed" : input.repo,
    });
    const shared = settings(accessConfig({ providers: [bedrock] }));
    await prepare(h.deps, job({ githubRepoId: 71 }), EXECUTION, shared);
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as RunManifest;
    expect(manifest.review.target).toMatchObject({ owner: "Acme", repo: "Renamed", number: 12 });
  });
});

describe("a requested review queued for an older head (NIC-2154)", () => {
  const OLD = "a".repeat(40);
  const shared = settings(accessConfig({ providers: [bedrock] }));

  async function run(overrides: Partial<WorkflowJob>, draft: boolean) {
    const h = harness({ pr: { draft } });
    const started: string[] = [];
    const startRun = h.deps.runs.startRun.bind(h.deps.runs);
    h.deps.runs.startRun = async (input) => {
      started.push(input.headSha);
      return startRun(input);
    };
    const queued = job({ headSha: OLD, actor: "lead", ...overrides });
    return { output: await prepare(h.deps, queued, EXECUTION, shared), started };
  }

  it.each(["review", "full_review"] as const)("runs a %s on a draft's head", async (requested) => {
    const { output, started } = await run({ requested }, true);
    expect(output.superseded).toBe(false);
    expect(output.batches.length).toBeGreaterThan(0);
    expect(started).toEqual([headSha]);
  });

  it.each([
    ["on a ready PR, whose push has its own run", { requested: "full_review" }, false],
    ["for a job nobody asked for", {}, true],
    ["once it waited for CI", { requested: "review", kind: "pr_checks" }, true],
    ["for an override's new decision", { requested: "review", claimsOnly: true }, true],
    ["for a verify run's decision", { requested: "review", verifySettled: true }, true],
  ] as const)("still ends the run %s", async (_name, overrides, draft) => {
    const { output, started } = await run(overrides, draft);
    expect(output).toEqual({ runId: runId(1), superseded: true, batches: [] });
    expect(started).toEqual([OLD]);
  });
});

describe("provider tuning in the batch inputs (NIC-1469)", () => {
  it("puts the providers' tuning, runtime settings included, in every batch input", async () => {
    const providers = {
      codex: { models: { fast: "", standard: "gpt-5-codex", deep: "" } },
      claude: {
        models: { fast: "haiku", standard: "claude-sonnet-5", deep: "opus" },
        effort: { standard: "medium" as const },
        thinkingTokens: { deep: 8192 },
      },
    };
    const h = harness({ stored: ["codex"] });
    const output = await prepare(h.deps, job(), EXECUTION, settings(PERSONAL, { providers }));
    expect(output.batches.length).toBeGreaterThan(0);
    for (const batch of output.batches) {
      const input = JSON.parse(h.objects.get(runKeys(runId(1)).batchInput(batch.index)) ?? "{}");
      expect(input).toMatchObject({ model: "sonnet", providers });
    }
  });

  it("leaves them out with none, as inputs were before", async () => {
    const h = harness({ stored: ["codex"] });
    const output = await prepare(h.deps, job(), EXECUTION, settings(PERSONAL, { providers: {} }));
    const [first] = output.batches;
    const input = JSON.parse(
      h.objects.get(runKeys(runId(1)).batchInput(first?.index ?? -1)) ?? "{}",
    );
    expect(input).not.toHaveProperty("providers");
  });
});

describe("pre-call tenant daily & monthly review budgets (NIC-1552)", () => {
  it("halts before cloning or calling models, posts one polite deduped PR comment, and does not spam redeliveries", async () => {
    const { budgetsSchema } = await import("@lgtmoose/config");
    const h = harness({ stored: ["codex"] });
    let cloned = false;
    h.deps.clone = async () => {
      cloned = true;
      throw new Error("unexpected clone");
    };
    const snap = {
      prDayRuns: 0,
      prDayUsd: 0,
      dayUsd: 25,
      repoMonthUsd: 0,
      monthUsd: 25,
      averageBatchUsd: undefined,
    };
    h.deps.spend = {
      budgets: budgetsSchema.parse({}),
      store: {
        snapshot: async () => snap,
        extend: async () => ({ settled: false, dispatched: [] }),
        reserve: async (_runId, _target, _now, decide) => ({
          snapshot: snap,
          decision: decide(snap),
        }),
        release: async () => undefined,
        recordFacts: async () => undefined,
        reserveVerify: async () => ({ reserved: false, repoMonthUsd: 0 }),
        settle: async () => undefined,
        unsettled: async () => [],
        markCapped: async () => undefined,
        lastCapped: async () => undefined,
        monthTotals: async () => ({ monthUsd: 25, repos: new Map() }),
        otherTenantsMonthUsd: async () => 0,
      },
      tenantBudgets: async () => ({ dailyUsd: 25, monthlyUsd: 150 }),
    };

    const first = await prepare(h.deps, job(), EXECUTION, settings());
    expect(first).toEqual({ runId: runId(1), superseded: true, batches: [] });
    expect(cloned).toBe(false);
    expect(h.turnedAway).toEqual(["spend_cap"]);
    expect([...h.comments.values()]).toHaveLength(1);
    expect([...h.comments.values()][0]?.body).toContain("daily review budget ($25.00)");
    expect([...h.comments.values()][0]?.body).toContain("No model calls were run");
    expect([...h.comments.values()][0]?.body).toContain("UTC");

    // Redelivery / subsequent run hits S3 notice cache -> zero new comments or GitHub mutations.
    const second = await prepare(
      h.deps,
      job({ eventAt: "2026-12-11T10:01:00Z", requested: "explain" }),
      EXECUTION,
      settings(),
    );
    expect(second).toEqual({ runId: runId(2), superseded: true, batches: [] });
    // One that only answers says so (NIC-2390).
    expect(h.turnedAwayJobs).toEqual([{ requested: "explain" }]);
    expect(cloned).toBe(false);
    expect([...h.comments.values()]).toHaveLength(1);
    expect(h.commentWrites).toHaveLength(1);

    // Even if S3 cache expires, editMarkedComment updates the existing comment rather than creating a second one.
    h.objects.clear();
    const third = await prepare(
      h.deps,
      job({ eventAt: "2026-12-11T10:02:00Z" }),
      EXECUTION,
      settings(),
    );
    expect(third).toEqual({ runId: runId(3), superseded: true, batches: [] });
    expect([...h.comments.values()]).toHaveLength(1);
    expect(h.commentWrites).toHaveLength(1);

    // Raising the limit mid-window updates the existing marked PR comment in place rather than staying stale.
    const bumpedSnap = { ...snap, dayUsd: 35, monthUsd: 35 };
    h.deps.spend = {
      ...h.deps.spend,
      store: {
        ...h.deps.spend.store,
        snapshot: async () => bumpedSnap,
      },
      tenantBudgets: async () => ({ dailyUsd: 35, monthlyUsd: 150 }),
    };
    const fourth = await prepare(
      h.deps,
      job({ eventAt: "2026-12-11T10:03:00Z" }),
      EXECUTION,
      settings(),
    );
    expect(fourth).toEqual({ runId: runId(4), superseded: true, batches: [] });
    expect([...h.comments.values()]).toHaveLength(1);
    expect([...h.comments.values()][0]?.body).toContain("daily review budget ($35.00)");

    // Room for a Sonnet batch ($0.27) but not the Opus one it runs ($0.45): stopped before the clone.
    const shared = { harness: "claude-code", auth: "api-key", credentials: "shared" } as const;
    h.deps.spend = {
      ...h.deps.spend,
      store: { ...h.deps.spend.store, snapshot: async () => ({ ...bumpedSnap, dayUsd: 34.7 }) },
      providers: { claude: { ...shared, models: { standard: "opus" } } },
    };
    const fifth = job({ eventAt: "2026-12-11T10:04:00Z" });
    expect(await prepare(h.deps, fifth, EXECUTION, settings())).toMatchObject({ batches: [] });
    expect(cloned).toBe(false);
  });

  it("keeps self-hosted budgets.monthlyUsd on the standard monthly spend-cap path without posting tenant notices", async () => {
    const { budgetsSchema } = await import("@lgtmoose/config");
    const h = harness({ stored: ["codex"] });
    const marked: string[] = [];
    const snap = {
      prDayRuns: 0,
      prDayUsd: 0,
      dayUsd: 50,
      repoMonthUsd: 50,
      monthUsd: 50,
      averageBatchUsd: undefined,
    };
    h.deps.spend = {
      budgets: budgetsSchema.parse({ monthlyUsd: 50 }),
      store: {
        snapshot: async () => snap,
        extend: async () => ({ settled: false, dispatched: [] }),
        reserve: async (_runId, _target, _now, decide) => ({
          snapshot: snap,
          decision: decide(snap),
        }),
        release: async () => undefined,
        recordFacts: async () => undefined,
        reserveVerify: async () => ({ reserved: false, repoMonthUsd: 0 }),
        settle: async () => undefined,
        unsettled: async () => [],
        markCapped: async (_runId, kind) => void marked.push(kind),
        lastCapped: async () => undefined,
        monthTotals: async () => ({ monthUsd: 50, repos: new Map() }),
        otherTenantsMonthUsd: async () => 0,
      },
      tenantBudgets: async () => ({}),
    };

    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output.superseded).toBe(false);
    expect(marked).toEqual(["monthly"]);
    expect([...h.comments.values()]).toEqual([]);
  });

  it("enforces tenant monthly review-unit budget before any model call", async () => {
    const { budgetsSchema } = await import("@lgtmoose/config");
    const h = harness({ stored: ["codex"] });
    let cloned = false;
    h.deps.clone = async () => {
      cloned = true;
      throw new Error("unexpected clone");
    };
    const zeroSnap = {
      prDayRuns: 0,
      prDayUsd: 0,
      dayUsd: 0,
      repoMonthUsd: 0,
      monthUsd: 0,
      averageBatchUsd: undefined,
    };
    h.deps.spend = {
      budgets: budgetsSchema.parse({}),
      store: {
        snapshot: async () => zeroSnap,
        extend: async () => ({ settled: false, dispatched: [] }),
        reserve: async (_runId, _target, _now, decide) => ({
          snapshot: zeroSnap,
          decision: decide(zeroSnap),
        }),
        release: async () => undefined,
        recordFacts: async () => undefined,
        reserveVerify: async () => ({ reserved: false, repoMonthUsd: 0 }),
        settle: async () => undefined,
        unsettled: async () => [],
        markCapped: async () => undefined,
        lastCapped: async () => undefined,
        monthTotals: async () => ({ monthUsd: 0, repos: new Map() }),
        otherTenantsMonthUsd: async () => 0,
      },
      tenantBudgets: async () => ({ monthlyReviewUnits: 100 }),
      tenantUsage: async () => ({
        dayUsd: 0,
        monthUsd: 0,
        dayReviewUnits: 4,
        monthReviewUnits: 100,
      }),
    };

    const halted = await prepare(h.deps, job(), EXECUTION, settings());
    expect(halted).toEqual({ runId: runId(1), superseded: true, batches: [] });
    expect(cloned).toBe(false);
    expect(h.turnedAway).toEqual(["spend_cap"]);
    expect([...h.comments.values()]).toHaveLength(1);
    expect([...h.comments.values()][0]?.body).toContain("monthly review budget (100 review units)");

    // One that only answers says so (NIC-2390).
    await prepare(h.deps, job({ requested: "replies" }), EXECUTION, settings());
    expect(h.turnedAway).toEqual(["spend_cap", "spend_cap"]);
    expect(h.turnedAwayJobs).toContainEqual({ requested: "replies" });
  });
});

describe("a tenant's monthly cap per repository (NIC-2420)", () => {
  /** A repository that has spent $40 this month, of its tenant's $45. */
  function spent(
    tenant: TenantBudgetCaps,
    options: { budgets?: object; lastCapped?: string; setup?: Setup } = {},
  ) {
    const h = harness({ stored: ["codex"], ...options.setup });
    const marked: string[] = [];
    const reserved: number[] = [];
    const reads = { tenantBudgets: 0 };
    const snapshot: SpendSnapshot = {
      prDayRuns: 0,
      prDayUsd: 0,
      dayUsd: 0,
      repoMonthUsd: 40,
      monthUsd: 45,
      averageBatchUsd: 1,
    };
    const store: Partial<SpendStore> = {
      snapshot: async () => snapshot,
      release: async () => undefined,
      recordFacts: async () => undefined,
      reserve: async (_runId, _target, _now, decide) => {
        const decision = decide(snapshot);
        reserved.push(decision?.batches ?? 0);
        return { snapshot, decision };
      },
      markCapped: async (_runId, kind) => void marked.push(kind),
      lastCapped: async () => options.lastCapped,
    };
    h.deps.spend = {
      budgets: budgetsSchema.parse(options.budgets ?? {}),
      store: store as SpendStore,
      tenantBudgets: async () => {
        reads.tenantBudgets += 1;
        return tenant;
      },
    };
    const reason = () => {
      const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as {
        spendCap?: { reason: string };
      };
      return manifest.spendCap?.reason;
    };
    return { h, store, marked, reserved, reads, reason };
  }

  it.each([
    ["alone", {}],
    ["below the deployment's", { perRepoMonthlyUsd: 100 }],
  ])("stops the review, and says whose cap it is, %s", async (_, budgets) => {
    const { h, marked, reserved, reads, reason } = spent({ perRepoMonthlyUsd: 40 }, { budgets });
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output).toMatchObject({ superseded: false, batches: [] });
    expect(reserved).toEqual([0]);
    expect(marked).toEqual(["repo_monthly"]);
    expect(reason()).toContain("its organization's monthly cap of $40.00 per repository");
    expect(reason()).toContain("an organization owner can raise it");
    // One repository's cap, not the whole workspace's budget: no budget notice.
    expect([...h.comments.values()]).toEqual([]);
    expect(reads.tenantBudgets).toBe(1);
  });

  it("ends before the clone once the pull request says so", async () => {
    const { h, reserved } = spent({ perRepoMonthlyUsd: 40 }, { lastCapped: "repo_monthly" });
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output).toMatchObject({ superseded: true, batches: [] });
    expect(h.turnedAway).toEqual(["spend_cap"]);
    expect(h.clones.count).toBe(0);
    expect(reserved).toEqual([]);
  });

  it.each([
    [
      "the deployment's",
      { perRepoMonthlyUsd: 40 },
      "",
      "its monthly spend cap of $40.00",
      "only the deployment's config can raise it",
    ],
    [
      "the repository's",
      {},
      "budgets:\n  monthly_usd: 30\n",
      "its own monthly cap of $30.00",
      "raise budgets.monthly_usd in .lgtmoose.yaml",
    ],
  ])("keeps %s cap, and its words, when that's lower", async (_, budgets, config, cap, raise) => {
    await git(work, "checkout", "--quiet", "main");
    baseSha = await commit({ ".lgtmoose.yaml": `${WALKTHROUGH_OFF}${config}# caps\n` }, "caps");
    await git(work, "checkout", "--quiet", "feature");
    const { h, reason } = spent({ perRepoMonthlyUsd: 40.5 }, { budgets });
    await prepare(h.deps, job(), EXECUTION, settings());
    expect(reason()).toContain(`this repository reached ${cap}`);
    expect(reason()).toContain(raise);
  });

  it("fails when it can't write what the reconciler settles by (NIC-2472)", async () => {
    // Swallowed, the facts an earlier try wrote would outlive its plan.
    const { h, store } = spent({});
    store.recordFacts = async () => {
      throw new Error("the database is down");
    };
    await expect(prepare(h.deps, job(), EXECUTION, settings())).rejects.toThrow(
      "the database is down",
    );
  });

  it("ends before the clone at the deployment's cap, reached with other tenants (NIC-2435)", async () => {
    const { h, store, reserved } = spent(
      { monthlyUsd: 100 },
      { budgets: { monthlyUsd: 100 }, lastCapped: "monthly" },
    );
    store.otherTenantsMonthUsd = async () => 55;
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output).toMatchObject({ superseded: true, batches: [] });
    expect(h.clones.count).toBe(0);
    expect(reserved).toEqual([]);
  });

  it.each([
    ["without its amount, with several tenants", true, "cap, so 1 batch wasn't run"],
    ["and its amount, with one", false, "cap of $40.00, so 1 batch wasn't run"],
  ])("names the deployment's cap %s (NIC-2446)", async (_, multiTenant, words) => {
    const { h, store, marked, reason } = spent({}, { budgets: { monthlyUsd: 40 } });
    store.otherTenantsMonthUsd = async () => 0;
    if (h.deps.spend !== undefined) h.deps.spend.multiTenant = multiTenant;
    await prepare(h.deps, job(), EXECUTION, settings());
    expect(marked).toEqual(["monthly"]);
    expect(reason()).toContain(`the deployment reached its monthly spend ${words}`);
    // All that post and the summary get.
    const stored = h.objects.get(runKeys(runId(1)).prepared) ?? "";
    expect(stored.includes("$40")).toBe(!multiTenant);
  });

  it.each([
    ["with room under it", { perRepoMonthlyUsd: 100 }],
    ["without one", {}],
  ])("runs the review %s", async (_, tenant) => {
    const { h, reserved, reason } = spent(tenant);
    const output = await prepare(h.deps, job(), EXECUTION, settings());
    expect(output.batches).toHaveLength(1);
    expect(reserved).toEqual([1]);
    expect(reason()).toBeUndefined();
  });

  it.each([
    ["is made again past it", { perRepoMonthlyUsd: 40 }, false],
    ["is still stopped by the tenant's budget", { monthlyUsd: 45 }, true],
  ])("an out-of-date decision %s", async (_, tenant, stopped) => {
    const { h } = spent(tenant, {
      lastCapped: "repo_monthly",
      setup: { lastReviewedSha: headSha },
    });
    h.deps.runs.decisionStale = async () => true;
    const asked = job({ headSha, requested: "review", claimsOnly: true, actor: "dev" });
    const output = await prepare(h.deps, asked, EXECUTION, settings());
    expect(output).toMatchObject({ superseded: stopped, batches: [] });
    expect(h.turnedAway).toEqual(stopped ? ["spend_cap"] : []);
  });
});

describe("a verify run's decision on a repository named with capitals (NIC-2132)", () => {
  it("finds the head reviewed, though its job has the name in lowercase", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const runs = drizzleRunStore(db);
    const reviewed = await runs.startRun({
      installationId: 7,
      repo: "Acme/App",
      number: 12,
      author: "dev",
      headSha,
      baseSha,
      executionArn: `${EXECUTION}-push`,
    });
    await runs.setPlan(reviewed.runId, { filesTotal: 1, kind: "first", fromSha: undefined });
    await runs.succeedRun(reviewed.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha,
      statusLabel: undefined,
      summaryCommentId: 10,
      review: { event: "APPROVE", id: 1 },
    });

    const h = harness({ stored: ["codex"] });
    h.deps.runs = runs;
    // What a verify run's finish queues (`decideAfterVerifyRun`).
    const decision = job({
      repo: "acme/app",
      headSha,
      requested: "review",
      claimsOnly: true,
      verifySettled: true,
      actor: "dev",
    });
    const output = await prepare(h.deps, decision, EXECUTION, settings());

    expect(h.logs.map((log) => log.message)).not.toContain(
      "verify decision not made: the head isn't reviewed",
    );
    expect(output).toMatchObject({ superseded: false, batches: [] });
    await client.close();
  }, 60_000);
});

describe("activeContributors manifest attribution in prepare (NIC-1553)", () => {
  it("records human PR author and commit co-authors on executed reviews while excluding bots and comment requesters", async () => {
    const h = harness({ stored: ["codex"] });
    const origGithub = h.deps.github.bind(h.deps);
    h.deps.github = async (installationId) => {
      const gh = await origGithub(installationId);
      return {
        ...gh,
        reader: {
          ...gh.reader,
          commitAuthors: async () => [
            { login: "bob", userId: 88, type: "User" },
            { login: "renovate[bot]", userId: 29139614, type: "Bot" },
          ],
        },
      };
    };

    const output = await prepare(
      h.deps,
      job({ kind: "comment", requested: "review", actor: "charlie" }),
      EXECUTION,
      settings(PERSONAL),
    );
    expect(output.superseded).toBe(false);
    const manifest = JSON.parse(h.objects.get(runKeys(runId(1)).prepared) ?? "{}") as {
      activeContributors?: { login: string; userId?: number; sourceKind: string }[];
    };
    expect(manifest.activeContributors).toEqual([
      { login: "dev", userId: AUTHOR_ID, sourceKind: "pr_opened" },
      { login: "bob", userId: 88, sourceKind: "pr_commit" },
    ]);

    // Conversation-only runs leave activeContributors omitted even with human PR author.
    const convo = await prepare(
      h.deps,
      job({ kind: "comment", requested: "replies", actor: "charlie", conversationOnly: true }),
      EXECUTION,
      settings(PERSONAL),
    );
    expect(convo.superseded).toBe(false);
    const convoManifest = JSON.parse(h.objects.get(runKeys(runId(2)).prepared) ?? "{}") as {
      activeContributors?: unknown;
    };
    expect(convoManifest.activeContributors).toBeUndefined();
  });
});

describe("free-tier repo and PR size limits in prepare (NIC-1072)", () => {
  it("turns away Cloud trial/open_source PRs exceeding maxChangedFiles, maxChangedLines, or maxRepoSizeKb before cloning, dedupes PR comment, and emits FreeTierSizeLimitBlocked EMF", async () => {
    const h = harness({
      stored: ["codex"],
      pr: { changedFiles: 251, changedLines: 1200, repoSizeKb: 40_000 },
    });
    let cloned = false;
    h.deps.clone = async () => {
      cloned = true;
      throw new Error("unexpected clone");
    };
    h.deps.multiTenant = true;
    h.deps.runs.tenantPlan = async () => ({ plan: "trial", limits: {} });

    const first = await prepare(h.deps, job(), EXECUTION, settings());
    expect(first).toEqual({ runId: runId(1), superseded: true, batches: [] });
    expect(cloned).toBe(false);
    expect(h.turnedAway).toEqual(["size_limit"]);
    expect([...h.comments.values()]).toHaveLength(1);
    expect([...h.comments.values()][0]?.body).toContain("250 changed files");
    expect([...h.comments.values()][0]?.body).toContain("251");
    expect([...h.comments.values()][0]?.body).toContain("upgrade to a paid plan");
    expect(h.logs.some((entry) => entry.fields?.FreeTierSizeLimitBlocked === 1)).toBe(true);
    const emf = h.logs.find((entry) => entry.fields?.FreeTierSizeLimitBlocked === 1)?.fields;
    expect(emf).toMatchObject({
      Scope: "abuse_guard",
      FreeTierSizeLimitBlocked: 1,
      plan: "trial",
      capKind: "changed_files",
      actual: 251,
      limit: 250,
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Scope"]],
            Metrics: [{ Name: "FreeTierSizeLimitBlocked", Unit: "Count" }],
          },
        ],
      },
    });

    // Redelivery with same violation uses S3 cache -> zero extra GitHub comment writes.
    const second = await prepare(h.deps, job(), EXECUTION, settings());
    expect(second).toEqual({ runId: runId(2), superseded: true, batches: [] });
    expect(h.commentWrites).toHaveLength(1);

    // open_source plan enforces maxChangedLines and maxRepoSizeKb too; updating PR edits single marked comment in place.
    h.deps.runs.tenantPlan = async () => ({ plan: "open_source", limits: {} });
    const origGithub = h.deps.github.bind(h.deps);
    h.deps.github = async (id) => {
      const gh = await origGithub(id);
      return {
        ...gh,
        reader: {
          ...gh.reader,
          pull: async (target) => ({
            ...(await gh.reader.pull(target)),
            changedFiles: 10,
            changedLines: 25_001,
            repoSizeKb: 10_000,
          }),
        },
      };
    };
    const third = await prepare(h.deps, job(), EXECUTION, settings());
    expect(third).toEqual({ runId: runId(3), superseded: true, batches: [] });
    expect([...h.comments.values()]).toHaveLength(1);
    expect([...h.comments.values()][0]?.body).toContain("25,000 changed lines");
    expect([...h.comments.values()][0]?.body).toContain("`open-source` plan");
  });

  it("honors tenants.limits overrides and leaves pro and self_hosted plans unlimited", async () => {
    // Raising maxChangedFiles via tenants.limits allows a 300-file PR on trial.
    const raised = harness({
      stored: ["codex"],
      pr: { changedFiles: 300, changedLines: 5_000, repoSizeKb: 10_000 },
    });
    raised.deps.multiTenant = true;
    raised.deps.runs.tenantPlan = async () => ({
      plan: "trial",
      limits: { maxChangedFiles: 400 },
    });
    const raisedOut = await prepare(raised.deps, job(), EXECUTION, settings());
    expect(raisedOut.superseded).toBe(false);
    expect(raised.turnedAway).toEqual([]);

    // Paid pro plan allows > 250 changed files and > 512 MB repo size without blocking.
    const pro = harness({
      stored: ["codex"],
      pr: { changedFiles: 400, changedLines: 40_000, repoSizeKb: 1_000_000 },
    });
    pro.deps.multiTenant = true;
    pro.deps.runs.tenantPlan = async () => ({ plan: "pro", limits: {} });
    const proOut = await prepare(pro.deps, job(), EXECUTION, settings());
    expect(proOut.superseded).toBe(false);
    expect(pro.turnedAway).toEqual([]);

    // Self-hosted mode never invokes free-tier caps even if PR size is huge.
    const selfHosted = harness({
      stored: ["codex"],
      pr: { changedFiles: 1_000, changedLines: 100_000, repoSizeKb: 5_000_000 },
    });
    selfHosted.deps.multiTenant = false;
    selfHosted.deps.runs.tenantPlan = async () => ({ plan: "trial", limits: {} });
    const shOut = await prepare(selfHosted.deps, job(), EXECUTION, settings());
    expect(shOut.superseded).toBe(false);
    expect(selfHosted.turnedAway).toEqual([]);
  });
});
