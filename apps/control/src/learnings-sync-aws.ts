import { learningSyncChecks, learningSyncs } from "@lgtmoose/db";
import {
  GitHubClient,
  GitHubError,
  appJwt,
  installationTokenProvider,
  repoPath,
} from "@lgtmoose/poster";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./database.js";
import { collaboratorPermissionOrThrow, orgRole } from "./github-access.js";
import {
  SyncFileUnreadable,
  SyncWriteRefused,
  type LearningSyncRecord,
  type LearningSyncStore,
  type LearningsSyncGitHub,
  type LearningsSyncRepos,
} from "./learnings-sync.js";
import type { GitHubAppCredentials } from "./reconcile-aws.js";
import { NotAFile, fileTextAt } from "./repo-config.js";

/**
 * `learning_syncs` and `learning_sync_checks` (NIC-838): the commits the learnings sync pushed,
 * and when it last checked each repository.
 */
export function drizzleLearningSyncStore(
  db: Db,
  now: () => Date = () => new Date(),
): LearningSyncStore {
  return {
    async latest(repo) {
      const [row] = await db
        .select()
        .from(learningSyncs)
        .where(and(eq(learningSyncs.repo, repo), isNull(learningSyncs.settledAt)))
        .orderBy(desc(learningSyncs.createdAt))
        .limit(1);
      return row === undefined
        ? undefined
        : ({
            id: row.id,
            repo: row.repo,
            prNumber: row.prNumber,
            commitSha: row.commitSha,
            contentSha256: row.contentSha256,
            learningIds: row.learningIds,
          } satisfies LearningSyncRecord);
    },
    async record(input) {
      await db.transaction(async (tx) => {
        await tx
          .update(learningSyncs)
          .set({ settledAt: now() })
          .where(and(eq(learningSyncs.repo, input.repo), isNull(learningSyncs.settledAt)));
        await tx.insert(learningSyncs).values({ ...input, learningIds: [...input.learningIds] });
      });
    },
    async settle(id) {
      await db
        .update(learningSyncs)
        .set({ settledAt: now() })
        .where(and(eq(learningSyncs.id, id), isNull(learningSyncs.settledAt)));
    },
    async unsettledRepos() {
      const rows = await db
        .selectDistinct({ repo: learningSyncs.repo })
        .from(learningSyncs)
        .where(isNull(learningSyncs.settledAt));
      return new Set(rows.map((row) => row.repo));
    },
    async checks() {
      const rows = await db.select().from(learningSyncChecks);
      return new Map(
        rows.map((row) => [row.repo, { at: row.checkedAt, enabled: row.syncEnabled }]),
      );
    },
    async markChecked(repo, enabled) {
      const at = now();
      await db
        .insert(learningSyncChecks)
        .values({ repo, checkedAt: at, syncEnabled: enabled })
        .onConflictDoUpdate({
          target: learningSyncChecks.repo,
          set: { checkedAt: at, syncEnabled: enabled },
        });
    },
  };
}

const installationsReply = z.array(
  z.object({
    id: z.number().int().positive(),
    account: z.object({ login: z.string() }).nullable(),
    permissions: z.record(z.string(), z.string()).default({}),
    suspended_at: z.string().nullable().optional(),
  }),
);
const repositoriesReply = z.object({
  repositories: z.array(z.object({ full_name: z.string(), archived: z.boolean().optional() })),
});
const repoReply = z.object({ default_branch: z.string().min(1) });
const branchReply = z.object({
  commit: z.object({ sha: z.string(), commit: z.object({ tree: z.object({ sha: z.string() }) }) }),
});
const pullReply = z.object({
  state: z.enum(["open", "closed"]),
  merged: z.boolean().default(false),
  merge_commit_sha: z.string().nullable().optional(),
  merged_by: z.object({ login: z.string() }).nullable().optional(),
  head: z.object({ sha: z.string() }),
  base: z.object({ ref: z.string() }).optional(),
});
const compareReply = z.object({ status: z.string() });
const pullsReply = z.array(z.object({ number: z.number().int().positive() }));
const shaReply = z.object({ sha: z.string() });
const numberReply = z.object({ number: z.number().int().positive() });

function split(repo: string): { owner: string; repo: string } {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, repo: name };
}

type Log = (message: string, fields?: Record<string, unknown>) => void;

/** GitHub as the App: its installations with the App JWT, the rest with installation tokens. */
export function githubLearningsSync(
  app: GitHubAppCredentials,
  options: { timeoutMs: number; log: Log; apiUrl?: string; fetch?: typeof fetch },
): LearningsSyncGitHub {
  const client = (token: () => Promise<string>) =>
    new GitHubClient({
      token,
      timeoutMs: options.timeoutMs,
      ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  const asApp = client(async () => appJwt(app.appId, app.privateKey));
  // The App's slug, read once with its own JWT, as the conversation Lambda does.
  let slugOnce: Promise<string> | undefined;
  return {
    slug() {
      slugOnce ??= asApp.request<{ slug?: unknown }>("GET", "/app").then((reply) => {
        if (typeof reply.slug !== "string") throw new Error("GET /app returned no slug.");
        return reply.slug;
      });
      slugOnce.catch(() => {
        slugOnce = undefined;
      });
      return slugOnce;
    },
    async installations() {
      const rows = installationsReply.parse(await asApp.list("/app/installations"));
      return rows.flatMap((row) =>
        row.account === null
          ? []
          : [
              {
                id: row.id,
                account: row.account.login,
                canWrite:
                  row.permissions.contents === "write" && row.permissions.pull_requests === "write",
                suspended: typeof row.suspended_at === "string",
              },
            ],
      );
    },
    async forInstallation(installationId) {
      const github = client(
        installationTokenProvider({
          ...app,
          installationId,
          timeoutMs: options.timeoutMs,
          ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        }),
      );
      return installationLearningsSync(github, options.log);
    },
  };
}

/** One installation's calls. Exported for tests with a fake `fetch`. */
export function installationLearningsSync(github: GitHubClient, log: Log): LearningsSyncRepos {
  const base = (repo: string) => repoPath(split(repo));
  return {
    async repositories() {
      const pages = await github.list(
        "/installation/repositories",
        (page) => repositoriesReply.parse(page).repositories,
      );
      return pages.map((repo) => ({ repo: repo.full_name, archived: repo.archived === true }));
    },
    async defaultBranch(repo) {
      const name = repoReply.parse(await github.request("GET", base(repo))).default_branch;
      let reply: unknown;
      try {
        reply = await github.request("GET", `${base(repo)}/branches/${encodeURIComponent(name)}`);
      } catch (error) {
        // An empty repository names a default branch that doesn't exist yet.
        if (error instanceof GitHubError && error.status === 404) return undefined;
        throw error;
      }
      const branch = branchReply.parse(reply);
      return { name, sha: branch.commit.sha, treeSha: branch.commit.commit.tree.sha };
    },
    async fileAt(repo, path, ref) {
      try {
        return await fileTextAt(github, repo, path, ref);
      } catch (error) {
        if (error instanceof NotAFile) throw new SyncFileUnreadable(error.message);
        throw error;
      }
    },
    async pull(repo, number) {
      const reply = pullReply.parse(await github.request("GET", `${base(repo)}/pulls/${number}`));
      return {
        state: reply.state,
        merged: reply.merged,
        mergeCommitSha: reply.merge_commit_sha ?? undefined,
        mergedBy: reply.merged_by?.login ?? undefined,
        headSha: reply.head.sha,
        baseRef: reply.base?.ref,
      };
    },
    async isAncestor(repo, ancestor, head) {
      let reply: unknown;
      try {
        reply = await github.request(
          "GET",
          `${base(repo)}/compare/${encodeURIComponent(ancestor)}...${encodeURIComponent(head)}`,
        );
      } catch (error) {
        // A commit GitHub doesn't know isn't in the head's history.
        if (error instanceof GitHubError && error.status === 404) return false;
        throw error;
      }
      // `ahead`: head has commits on top of ancestor; `behind` or `diverged`: it doesn't hold it.
      const { status } = compareReply.parse(reply);
      return status === "identical" || status === "ahead";
    },
    async openPull(repo, branch, into) {
      const head = `${split(repo).owner}:${branch}`;
      // Only one into the default branch: a PR from the branch into another isn't the sync PR.
      const rows = pullsReply.parse(
        await github.request(
          "GET",
          `${base(repo)}/pulls?state=open&head=${encodeURIComponent(head)}&base=${encodeURIComponent(into)}&per_page=1`,
        ),
      );
      return rows[0]?.number;
    },
    async commit(repo, branch, from, file, message) {
      const tree = shaReply.parse(
        await github.request("POST", `${base(repo)}/git/trees`, {
          base_tree: from.treeSha,
          tree: [{ path: file.path, mode: "100644", type: "blob", content: file.content }],
        }),
      ).sha;
      const commit = shaReply.parse(
        await github.request("POST", `${base(repo)}/git/commits`, {
          message,
          tree,
          parents: [from.sha],
        }),
      ).sha;
      // Move the branch, or create it when it isn't there yet. A 422 on either is GitHub
      // refusing the update, such as for a ruleset.
      let exists = true;
      try {
        await github.request("GET", `${base(repo)}/git/ref/heads/${branch}`);
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
        exists = false;
      }
      try {
        if (exists) {
          await github.request("PATCH", `${base(repo)}/git/refs/heads/${branch}`, {
            sha: commit,
            force: true,
          });
        } else {
          await github.request("POST", `${base(repo)}/git/refs`, {
            ref: `refs/heads/${branch}`,
            sha: commit,
          });
        }
      } catch (error) {
        if (error instanceof GitHubError && error.status === 422) {
          throw new SyncWriteRefused(error.message);
        }
        throw error;
      }
      return commit;
    },
    async createPull(repo, pull) {
      return numberReply.parse(await github.request("POST", `${base(repo)}/pulls`, pull)).number;
    },
    async closePull(repo, number) {
      await github.request("PATCH", `${base(repo)}/pulls/${number}`, { state: "closed" });
    },
    permissions: (repo, login) => collaboratorPermissionOrThrow(github, split(repo), login),
    orgRoles: (org, login) => orgRole(github, org, login, log),
  };
}
