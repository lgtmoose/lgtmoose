import {
  KNOWN_BOT_LOGINS,
  getBillingPeriodKey,
  isBotLogin,
  isBotUser,
  normalizeContributorLogin,
  type ContributorCandidate,
  type ContributorSourceKind,
} from "@lgtmoose/config";

/**
 * Shared bot detection, UTC billing-period formatting, and active-contributor eligibility rules
 * (`NIC-1553`, `NIC-1076`).
 */
export {
  KNOWN_BOT_LOGINS,
  getBillingPeriodKey,
  isBotLogin,
  isBotUser,
  normalizeContributorLogin,
  type ContributorCandidate,
  type ContributorSourceKind,
};

export interface EligibleActiveContributor {
  login: string;
  userId?: number | undefined;
  sourceKind: ContributorSourceKind;
}

export interface EligibleContributorInput {
  /** True only when a PR code review actually executed (not comment-only, not skipped/turned away). */
  executedReview: boolean;
  /** The PR's author (`pull_request.user`). */
  prAuthor?: ContributorCandidate | undefined;
  /** Job trigger metadata (`kind`, `actor`, `botActor`). */
  job?:
    | {
        kind?: string | undefined;
        actor?: string | undefined;
        botActor?: boolean | undefined;
      }
    | undefined;
  /** Verified GitHub commit authors/committers on the reviewed PR. */
  commitAuthors?: readonly ContributorCandidate[] | undefined;
}

const PUSH_JOB_KINDS: ReadonlySet<string> = new Set(["pr_opened", "pr_updated"]);

/**
 * Computes the deduplicated human contributors eligible for monthly seat billing from a reviewed PR.
 *
 * Rules:
 * - Non-executed runs (`executedReview === false`, e.g., skipped, turned away, `conversationOnly`,
 *   `claimsOnly`) yield `[]`.
 * - Bot accounts (`isBotUser`) are strictly excluded.
 * - Comment-only / reply / review triggers (`comment`, `review`, `review_comment`,
 *   `thread_resolved`, `thread_unresolved`) never bill the commenter (`job.actor`); only the PR
 *   author and verified PR push/commit contributors count.
 * - Deduplicates within the PR by GitHub numeric `userId` (preferred) or lowercased `login`,
 *   merging `userId` across entries that share the same normalized login.
 */
export function eligibleActiveContributors(
  input: EligibleContributorInput,
): EligibleActiveContributor[] {
  if (!input.executedReview) return [];

  const raw: { login: string; userId?: number | undefined; sourceKind: ContributorSourceKind }[] =
    [];

  if (input.prAuthor !== undefined && !isBotUser(input.prAuthor)) {
    const login = normalizeContributorLogin(input.prAuthor.login);
    raw.push({
      login,
      ...(input.prAuthor.userId === undefined ? {} : { userId: input.prAuthor.userId }),
      sourceKind: "pr_opened",
    });
  }

  if (
    input.job?.actor !== undefined &&
    input.job.kind !== undefined &&
    PUSH_JOB_KINDS.has(input.job.kind) &&
    !isBotUser({ login: input.job.actor, botActor: input.job.botActor })
  ) {
    raw.push({
      login: normalizeContributorLogin(input.job.actor),
      sourceKind: "pr_push",
    });
  }

  for (const author of input.commitAuthors ?? []) {
    if (isBotUser(author)) continue;
    raw.push({
      login: normalizeContributorLogin(author.login),
      ...(author.userId === undefined ? {} : { userId: author.userId }),
      sourceKind: "pr_commit",
    });
  }

  // Merge userId across entries sharing the same normalized login first, then dedupe by id:<id>
  // or login:<login>.
  const userIdByLogin = new Map<string, number>();
  for (const entry of raw) {
    if (entry.userId !== undefined && !userIdByLogin.has(entry.login)) {
      userIdByLogin.set(entry.login, entry.userId);
    }
  }

  const deduped = new Map<string, EligibleActiveContributor>();
  for (const entry of raw) {
    const resolvedId = entry.userId ?? userIdByLogin.get(entry.login);
    const key = resolvedId === undefined ? `login:${entry.login}` : `id:${resolvedId}`;
    const existing = deduped.get(key);
    if (existing === undefined) {
      deduped.set(key, {
        login: entry.login,
        ...(resolvedId === undefined ? {} : { userId: resolvedId }),
        sourceKind: entry.sourceKind,
      });
    }
  }

  return [...deduped.values()];
}
