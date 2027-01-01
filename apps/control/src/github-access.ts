import type { OrgRole } from "@lgtmoose/learnings";
import { GitHubError, type GitHubClient } from "@lgtmoose/poster";
import { z } from "zod";
import { toPermission, type Permission } from "./thread-policy.js";

/**
 * Who someone is on GitHub, as LGTMoose's trust rules read it: their permission on a repository
 * and their role in an org. Shared by the post step (who resolved a thread) and the
 * conversation handler (who sent a command). A read that fails counts as no access, so a rule
 * that needs access is never passed on an error.
 */

type Log = (message: string, fields?: Record<string, unknown>) => void;

/** The collaborators API: `role_name` (with maintain and triage), else `permission`. */
export async function collaboratorPermission(
  client: Pick<GitHubClient, "request">,
  target: { owner: string; repo: string },
  login: string,
  log: Log,
): Promise<Permission> {
  try {
    return toCollaboratorPermission(
      await client.request<CollaboratorReply>("GET", collaboratorPath(target, login)),
    );
  } catch (error) {
    // Not a collaborator (a 404): no access. Anything else is a failed read, treated the same
    // way. Both are logged.
    log("collaborator permission unread", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "none";
  }
}

/**
 * `collaboratorPermission` for a caller that must tell a failed read from no access: a login
 * GitHub doesn't know (404) has none, and any other failure throws.
 */
export async function collaboratorPermissionOrThrow(
  client: Pick<GitHubClient, "request">,
  target: { owner: string; repo: string },
  login: string,
): Promise<Permission> {
  let reply: CollaboratorReply;
  try {
    reply = await client.request<CollaboratorReply>("GET", collaboratorPath(target, login));
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return "none";
    throw error;
  }
  return toCollaboratorPermission(reply);
}

type CollaboratorReply = { permission?: unknown; role_name?: unknown };

const collaboratorPath = (target: { owner: string; repo: string }, login: string) =>
  `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/collaborators/${encodeURIComponent(login)}/permission`;

/** `role_name` has maintain and triage; `permission` folds them into write and read. */
function toCollaboratorPermission(reply: CollaboratorReply): Permission {
  const role = typeof reply.role_name === "string" ? reply.role_name : undefined;
  const permission = typeof reply.permission === "string" ? reply.permission : undefined;
  const named = toPermission(role);
  return named !== "none" ? named : toPermission(permission);
}

/**
 * The org memberships API: an active owner is `admin`, an active member `member`. An account
 * that isn't an org (a user) has no memberships: only that user counts, as `admin`.
 */
export async function orgRole(
  client: Pick<GitHubClient, "request">,
  org: string,
  login: string,
  log: Log,
): Promise<OrgRole> {
  try {
    const reply = await client.request<{ role?: unknown; state?: unknown }>(
      "GET",
      `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
    );
    if (reply.state !== "active") return "none";
    if (reply.role === "admin") return "admin";
    return reply.role === "member" ? "member" : "none";
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) {
      // Not a member, or not an org at all: a user account's owner is the user.
      try {
        const account = await client.request<{ type?: unknown; login?: unknown }>(
          "GET",
          `/users/${encodeURIComponent(org)}`,
        );
        const name = typeof account.login === "string" ? account.login : undefined;
        const isOwner = account.type === "User" && name?.toLowerCase() === login.toLowerCase();
        return isOwner ? "admin" : "none";
      } catch (inner) {
        log("account unread", { error: inner instanceof Error ? inner.message : String(inner) });
        return "none";
      }
    }
    log("org membership unread", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "none";
  }
}

/** One entry of a branch's activity: what changed it, to which commit, and who did. */
export interface BranchActivity {
  /** As GitHub gives it: `refs/heads/<branch>`. */
  ref: string;
  /** GitHub's `activity_type`: `push`, `force_push`, `branch_creation`, `pr_merge` and others. */
  type: string;
  /** The commit it left the branch at. */
  after: string;
  /** Undefined when GitHub names nobody. */
  actor?: { login: string; type: string };
}

const activitySchema = z.array(
  z.object({
    ref: z.string(),
    activity_type: z.string(),
    after: z.string(),
    actor: z.object({ login: z.string(), type: z.string() }).nullable(),
  }),
);

/**
 * The newest activity on a branch (NIC-1987), which names who pushed its head; undefined with none.
 * Needs Contents read. Throws when it can't be read, so a caller can't take that for an answer.
 */
export async function latestBranchActivity(
  client: Pick<GitHubClient, "request">,
  target: { owner: string; repo: string },
  branch: string,
): Promise<BranchActivity | undefined> {
  const ref = encodeURIComponent(`refs/heads/${branch}`);
  const [entry] = activitySchema.parse(
    await client.request<unknown>(
      "GET",
      `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/activity?ref=${ref}&direction=desc&per_page=1`,
    ),
  );
  if (entry === undefined) return undefined;
  const { activity_type: type, after, actor } = entry;
  return { ref: entry.ref, type, after, ...(actor === null ? {} : { actor }) };
}
