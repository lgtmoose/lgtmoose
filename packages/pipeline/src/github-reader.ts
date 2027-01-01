import { isBotUser } from "@lgtmoose/core";
import { z } from "zod";
import {
  ciRunsToRead,
  presentCiEvidence,
  type RawAnnotation,
  type RawCheckRun,
  type RawCommitStatus,
} from "./ci.js";
import type { PullComment, PullCommitAuthor, PullReader, PullTarget } from "./pull.js";

/**
 * One authenticated GitHub REST GET, resolving to the JSON body: the CLI's request helper with
 * a local token, or the control task's client with an installation token.
 */
export type GitHubGet = (path: string) => Promise<unknown>;

const SHA = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

const pullSchema = z.object({
  title: z.string(),
  body: z.string().nullable(),
  state: z.string(),
  user: z
    .object({
      login: z.string(),
      id: z.number().int().positive().optional(),
      type: z.string().optional(),
    })
    .nullable(),
  author_association: z.string().optional(),
  head: z.object({
    sha: SHA,
    ref: z.string(),
    // Null when the head repository (a fork) was deleted.
    repo: z.object({ full_name: z.string() }).nullish(),
  }),
  base: z.object({
    sha: SHA,
    ref: z.string(),
    repo: z
      .object({
        private: z.boolean(),
        default_branch: z.string().optional(),
        full_name: z.string().optional(),
        size: z.number().int().nonnegative().optional(),
      })
      .nullish(),
  }),
  // Missing or null outside a stack. Anything unexpected counts as no stack, never a failed read.
  stack: z
    .object({ base: z.object({ ref: z.string().regex(/\S/) }) })
    .nullish()
    .catch(undefined),
  labels: z.array(z.object({ name: z.string() })).optional(),
  draft: z.boolean().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changed_files: z.number().int().nonnegative().optional(),
});

const checkRunsSchema = z.object({
  check_runs: z.array(
    z.object({
      id: z.number().int().optional(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable().optional(),
      // Title and summary only. `output.text` is the raw log and is not read.
      output: z
        .object({
          title: z.string().nullable().optional(),
          summary: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    }),
  ),
});

const combinedStatusSchema = z.object({
  statuses: z.array(
    z.object({
      context: z.string(),
      state: z.string(),
      description: z.string().nullable().optional(),
    }),
  ),
});

const annotationsSchema = z.array(
  z.object({
    path: z.string().optional(),
    start_line: z.number().int().nullable().optional(),
    message: z.string().nullable().optional(),
  }),
);

/** The rules API's rules for a branch: required status checks are one type. */
const branchRulesSchema = z.array(
  z.object({
    type: z.string(),
    parameters: z
      .object({
        required_status_checks: z.array(z.object({ context: z.string() })).optional(),
      })
      .passthrough()
      .optional(),
  }),
);

/** "Get a branch": its classic protection's required checks, as a reader sees them. */
const branchSchema = z.object({
  protection: z
    .object({
      required_status_checks: z
        .object({
          contexts: z.array(z.string()).optional(),
          checks: z.array(z.object({ context: z.string() })).optional(),
        })
        .nullish(),
    })
    .nullish(),
});

/** Pages of check runs read for one commit: 300 is far more than any repo's CI runs. */
const CHECK_RUN_PAGES = 3;

/** A git ref (`GET /git/ref/heads/<branch>`): the commit it points at. */
const refSchema = z.object({ object: z.object({ sha: SHA }) });

/** Two commits compared (`GET /compare/<base>...<head>`): only their merge base. */
const compareSchema = z.object({ merge_base_commit: z.object({ sha: SHA }) });

/** One file from the contents API: base64 for a file, an array for a directory. */
const contentsSchema = z.object({
  type: z.literal("file"),
  encoding: z.literal("base64"),
  content: z.string(),
});

/** Whether a request failed with this HTTP status, from whichever client made it. */
function hasStatus(error: unknown, status: number): boolean {
  return (
    typeof error === "object" && error !== null && (error as { status?: unknown }).status === status
  );
}

const issueCommentSchema = z.object({
  id: z.number().int().optional(),
  body: z.string().nullable().optional(),
  user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
  author_association: z.string().optional(),
  performed_via_github_app: z.object({ id: z.number().int() }).nullable().optional(),
  html_url: z.string().optional(),
});

const reviewSchema = z.object({ state: z.string(), commit_id: z.string() });

const reviewCommentSchema = issueCommentSchema.extend({
  path: z.string(),
  line: z.number().int().positive().nullable().optional(),
  start_line: z.number().int().positive().nullable().optional(),
  side: z.enum(["LEFT", "RIGHT"]).nullable().optional(),
  in_reply_to_id: z.number().int().positive().optional(),
});

/** A bot per GitHub: an App's account (`type: "Bot"`), `[bot]`, or known automation login. */
function authorTypeOf(user: { login: string; type?: string | undefined } | null): "bot" | "human" {
  if (user === null) return "human";
  return isBotUser(user) ? "bot" : "human";
}

/**
 * Whether the PR comes from another repository than its base (a fork). A deleted head repository
 * counts as a fork. Undefined when GitHub didn't name the base repository.
 */
function fromForkOf(pr: z.infer<typeof pullSchema>): boolean | undefined {
  const base = pr.base.repo?.full_name;
  if (base === undefined) return undefined;
  const head = pr.head.repo?.full_name;
  return head === undefined || head.toLowerCase() !== base.toLowerCase();
}

const PAGE_SIZE = 100;

/** Reads PRs and their comments with the REST API, through `get`. */
export function githubPullReader(get: GitHubGet): PullReader {
  const base = (t: PullTarget) =>
    `/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}`;

  /** Pages through a list endpoint until it runs out or `limit` items are read. */
  async function list<T>(path: string, schema: z.ZodType<T>, limit: number): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; items.length < limit; page += 1) {
      const reply = z
        .array(z.unknown())
        .parse(await get(`${path}?per_page=${PAGE_SIZE}&page=${page}`));
      for (const item of reply) {
        const parsed = schema.safeParse(item);
        if (parsed.success) items.push(parsed.data);
      }
      if (reply.length < PAGE_SIZE) break;
    }
    return items.slice(0, limit);
  }

  async function listedRuns(target: PullTarget, sha: string): Promise<RawCheckRun[]> {
    const runs: RawCheckRun[] = [];
    for (let page = 1; page <= CHECK_RUN_PAGES; page += 1) {
      const reply = checkRunsSchema.parse(
        await get(
          `${base(target)}/commits/${sha}/check-runs?filter=latest&per_page=${PAGE_SIZE}&page=${page}`,
        ),
      );
      for (const run of reply.check_runs) {
        const title = run.output?.title ?? undefined;
        const summary = run.output?.summary ?? undefined;
        const conclusion = run.conclusion ?? undefined;
        runs.push({
          name: run.name,
          status: run.status,
          ...(run.id === undefined ? {} : { id: run.id }),
          ...(conclusion === undefined ? {} : { conclusion }),
          ...(title === undefined || title === "" ? {} : { title }),
          ...(summary === undefined || summary === "" ? {} : { summary }),
        });
      }
      if (reply.check_runs.length < PAGE_SIZE) break;
    }
    return runs;
  }

  async function listedStatuses(target: PullTarget, sha: string): Promise<RawCommitStatus[]> {
    // An App installed before it asked for `statuses: read` gets 403 here (404 on some private
    // repositories): then only check runs count, as docs/upgrading.md says.
    try {
      const reply = combinedStatusSchema.parse(
        await get(`${base(target)}/commits/${sha}/status?per_page=${PAGE_SIZE}`),
      );
      return reply.statuses.map((status) => {
        const description = status.description ?? "";
        return {
          context: status.context,
          state: status.state,
          ...(description === "" ? {} : { description }),
        };
      });
    } catch (error) {
      if (!hasStatus(error, 403) && !hasStatus(error, 404)) throw error;
      return [];
    }
  }

  async function annotationsFor(
    target: PullTarget,
    id: number | undefined,
  ): Promise<RawAnnotation[]> {
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0) return [];
    try {
      const notes = annotationsSchema.parse(
        await get(`${base(target)}/check-runs/${id}/annotations?per_page=${PAGE_SIZE}`),
      );
      return notes.flatMap((note) => {
        const path = note.path?.trim() ?? "";
        const message = note.message?.trim() ?? "";
        if (path === "" || message === "") return [];
        const line = note.start_line;
        return [
          {
            path,
            message,
            ...(typeof line === "number" && line > 0 ? { line } : {}),
          },
        ];
      });
    } catch {
      // One check's annotations being unreadable leaves its title and summary.
      return [];
    }
  }

  return {
    async pull(target) {
      const pr = pullSchema.parse(await get(`${base(target)}/pulls/${target.number}`));
      const fromFork = fromForkOf(pr);
      return {
        title: pr.title,
        body: pr.body ?? "",
        author: pr.user?.login ?? "ghost",
        ...(pr.user?.id === undefined ? {} : { authorId: pr.user.id }),
        ...(pr.user === null ? {} : { authorType: authorTypeOf(pr.user) }),
        ...(pr.user?.type === undefined ? {} : { authorAccountType: pr.user.type }),
        ...(fromFork === undefined ? {} : { fromFork }),
        ...(pr.author_association === undefined ? {} : { association: pr.author_association }),
        ...(pr.base.repo === null || pr.base.repo === undefined
          ? {}
          : { repoPrivate: pr.base.repo.private }),
        ...(pr.base.repo?.default_branch === undefined
          ? {}
          : { defaultBranch: pr.base.repo.default_branch }),
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        baseSha: pr.base.sha,
        baseRef: pr.base.ref,
        ...(pr.stack === null || pr.stack === undefined ? {} : { stackBaseRef: pr.stack.base.ref }),
        state: pr.state,
        ...(pr.labels === undefined ? {} : { labels: pr.labels.map((label) => label.name) }),
        // Unsaid counts as a draft, which is never approved (NIC-2113).
        draft: pr.draft ?? true,
        ...(pr.additions === undefined || pr.deletions === undefined
          ? {}
          : { changedLines: pr.additions + pr.deletions }),
        ...(pr.changed_files === undefined ? {} : { changedFiles: pr.changed_files }),
        ...(pr.base.repo?.size === undefined ? {} : { repoSizeKb: pr.base.repo.size }),
      };
    },
    async checksAt(target, sha) {
      if (!SHA.safeParse(sha).success) throw new Error("Not a commit SHA.");
      const [runs, statuses] = await Promise.all([
        listedRuns(target, sha),
        listedStatuses(target, sha),
      ]);
      return {
        runs: runs.map((run) => ({
          name: run.name,
          status: run.status,
          conclusion: run.conclusion,
        })),
        statuses: statuses.map((status) => ({ context: status.context, state: status.state })),
      };
    },
    async ciEvidence(target, sha, required) {
      if (!SHA.safeParse(sha).success) throw new Error("Not a commit SHA.");
      const [runs, statuses] = await Promise.all([
        listedRuns(target, sha),
        listedStatuses(target, sha),
      ]);
      const chosen = ciRunsToRead(runs, statuses, required);
      const annotated = await Promise.all(
        chosen.runs.map(async (run) => ({
          ...run,
          annotations: await annotationsFor(target, run.id),
        })),
      );
      return presentCiEvidence(annotated, chosen.statuses);
    },
    async requiredChecks(target, branch) {
      const encoded = branch.split("/").map(encodeURIComponent).join("/");
      const names = new Set<string>();
      // Rulesets: readable with `metadata`.
      try {
        for (const rule of branchRulesSchema.parse(
          await get(`${base(target)}/rules/branches/${encoded}?per_page=${PAGE_SIZE}`),
        )) {
          if (rule.type !== "required_status_checks") continue;
          for (const check of rule.parameters?.required_status_checks ?? []) {
            names.add(check.context);
          }
        }
      } catch (error) {
        if (!hasStatus(error, 404)) throw error;
      }
      // Classic branch protection, as "Get a branch" shows it to a reader.
      try {
        const protection = branchSchema.parse(await get(`${base(target)}/branches/${encoded}`))
          .protection?.required_status_checks;
        for (const name of protection?.contexts ?? []) names.add(name);
        for (const check of protection?.checks ?? []) names.add(check.context);
      } catch (error) {
        if (!hasStatus(error, 404)) throw error;
      }
      return [...names];
    },
    async fileAt(target, sha, path) {
      if (!SHA.safeParse(sha).success) throw new Error("Not a commit SHA.");
      const encoded = path.split("/").map(encodeURIComponent).join("/");
      let reply: unknown;
      try {
        reply = await get(`${base(target)}/contents/${encoded}?ref=${sha}`);
      } catch (error) {
        if (hasStatus(error, 404)) return undefined;
        throw error;
      }
      const file = contentsSchema.safeParse(reply);
      if (!file.success) return undefined;
      return Buffer.from(file.data.content, "base64").toString("utf8");
    },
    async mergeBase(target, baseSha, headSha) {
      const [from, to] = [SHA.parse(baseSha), SHA.parse(headSha)];
      return compareSchema.parse(await get(`${base(target)}/compare/${from}...${to}?per_page=1`))
        .merge_base_commit.sha;
    },
    async branchTip(target, branch) {
      const encoded = branch.split("/").map(encodeURIComponent).join("/");
      const ref = refSchema.parse(await get(`${base(target)}/git/ref/heads/${encoded}`));
      return ref.object.sha;
    },
    async comments(target, limit) {
      const [general, inline] = await Promise.all([
        list(`${base(target)}/issues/${target.number}/comments`, issueCommentSchema, limit),
        list(`${base(target)}/pulls/${target.number}/comments`, reviewCommentSchema, limit),
      ]);
      const comments: PullComment[] = [
        // General comments carry who wrote them too, for the prompt-injection detector. Without a
        // `path` they're never taken for other reviewers' findings.
        ...general.map((c) => ({
          author: c.user?.login ?? "ghost",
          body: c.body ?? "",
          authorType: authorTypeOf(c.user),
          ...(c.author_association === undefined ? {} : { association: c.author_association }),
          ...(typeof c.performed_via_github_app?.id === "number"
            ? { viaAppId: c.performed_via_github_app.id }
            : {}),
          ...(c.html_url === undefined ? {} : { url: c.html_url }),
        })),
        ...inline.map((c) => ({
          ...(c.id === undefined ? {} : { id: c.id }),
          author: c.user?.login ?? "ghost",
          body: c.body ?? "",
          path: c.path,
          ...(typeof c.line === "number" ? { line: c.line } : {}),
          ...(typeof c.start_line === "number" ? { startLine: c.start_line } : {}),
          ...(typeof c.side === "string" ? { side: c.side } : {}),
          authorType: authorTypeOf(c.user),
          ...(c.author_association === undefined ? {} : { association: c.author_association }),
          ...(c.in_reply_to_id === undefined ? {} : { inReplyTo: c.in_reply_to_id }),
          ...(typeof c.performed_via_github_app?.id === "number"
            ? { viaAppId: c.performed_via_github_app.id }
            : {}),
          ...(c.html_url === undefined ? {} : { url: c.html_url }),
        })),
      ];
      return comments.filter((c) => c.body.trim() !== "");
    },
    async review(target, reviewId) {
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0) throw new Error("Not a review ID.");
      const review = reviewSchema.parse(
        await get(`${base(target)}/pulls/${target.number}/reviews/${reviewId}`),
      );
      return { state: review.state, commitId: review.commit_id };
    },
    async commitAuthors(target) {
      const commitUser = z
        .object({
          login: z.string(),
          id: z.number().int().positive().optional(),
          type: z.string().optional(),
        })
        .nullish();
      const prCommitsSchema = z.array(
        z.object({
          author: commitUser,
          committer: commitUser,
        }),
      );
      try {
        const commits = prCommitsSchema.parse(
          await get(`${base(target)}/pulls/${target.number}/commits?per_page=${PAGE_SIZE}`),
        );
        const authors: PullCommitAuthor[] = [];
        for (const commit of commits) {
          for (const account of [commit.author, commit.committer]) {
            if (account == null || account.login.trim() === "") continue;
            authors.push({
              login: account.login,
              ...(account.id === undefined ? {} : { userId: account.id }),
              ...(account.type === undefined ? {} : { type: account.type }),
            });
          }
        }
        return authors;
      } catch (error) {
        if (hasStatus(error, 404) || hasStatus(error, 422)) return [];
        throw error;
      }
    },
  };
}
