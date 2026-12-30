import type { PullTarget } from "@lgtmoose/pipeline";
import { z } from "zod";

/** One review thread on a PR: whether it's resolved, and its first comment's ID. */
export interface ReviewThread {
  resolved: boolean;
  /**
   * The REST ID of the thread's first comment (GraphQL's `fullDatabaseId`: review-comment IDs
   * are past 2^31, too big for `databaseId`); undefined if it was deleted.
   */
  firstCommentId: number | undefined;
  /** Who resolved it, for a resolved thread; undefined when GitHub doesn't say (a ghost). */
  resolvedBy?: string;
  /** The thread's GraphQL node ID, to resolve it. */
  id?: string;
}

/**
 * A PR's review threads. `partial` when some may be missing: GitHub left some out (errors with
 * data), one came without its ID, or there were more pages than are read. Unset, the list is
 * the PR's every thread, so one not in it is gone.
 */
export type ReviewThreadList = ReviewThread[] & { partial?: true };

/** Reads a PR's review threads. GraphQL only: REST doesn't say whether a thread is resolved. */
export interface ReviewThreadReader {
  reviewThreads(target: PullTarget): Promise<ReviewThreadList>;
}

/** One authenticated GitHub GraphQL request, resolving to the JSON body (`data` and `errors`). */
export type GraphQl = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

const QUERY = `query ($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved resolvedBy { login } comments(first: 1) { nodes { fullDatabaseId } } }
      }
    }
  }
}`;

const replySchema = z.object({
  data: z
    .object({
      repository: z
        .object({
          pullRequest: z
            .object({
              reviewThreads: z.object({
                pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
                nodes: z.array(
                  z
                    .object({
                      id: z.string().optional(),
                      isResolved: z.boolean(),
                      resolvedBy: z.object({ login: z.string() }).nullable().optional(),
                      comments: z.object({
                        nodes: z.array(
                          z
                            .object({
                              // A BigInt, sent as a string (a number from some servers).
                              fullDatabaseId: z.union([z.string(), z.number()]).nullable(),
                            })
                            .nullable(),
                        ),
                      }),
                    })
                    .nullable(),
                ),
              }),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

/**
 * A comment ID from `fullDatabaseId`: a whole number within JavaScript's exact range (2^53;
 * GitHub's IDs are in the billions), else undefined. `github_comment_id` is a Postgres bigint.
 */
function commentId(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && !/^[1-9][0-9]*$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** Most pages read: 100 threads each. A PR with more is unusual; the rest are left alone. */
const MAX_PAGES = 20;

/**
 * Reads review threads through GitHub GraphQL, 100 at a time. A reply with errors but data
 * (some threads unreadable) is used as far as it goes: the failed nodes come back null and are
 * skipped, and the errors go to `onErrors`. Only a reply with no threads at all fails.
 */
export function graphQlThreadReader(
  graphql: GraphQl,
  onErrors: (messages: string[]) => void = () => {},
): ReviewThreadReader {
  return {
    async reviewThreads(target) {
      const threads: ReviewThreadList = [];
      let partial = false;
      let after: string | null = null;
      let more = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const reply = replySchema.parse(
          await graphql(QUERY, {
            owner: target.owner,
            repo: target.repo,
            number: target.number,
            after,
          }),
        );
        const errors = (reply.errors ?? []).map((error) => error.message);
        const list = reply.data?.repository?.pullRequest?.reviewThreads;
        if (list === undefined) {
          throw new Error(
            errors.length > 0
              ? `GitHub GraphQL: ${errors.join("; ")}`
              : "GitHub GraphQL: no such pull request.",
          );
        }
        if (errors.length > 0) {
          onErrors(errors);
          partial = true;
        }
        for (const node of list.nodes) {
          if (node === null) {
            partial = true;
            continue;
          }
          // Without its ID, or its first comment's, it can't be found by either.
          if (node.id === undefined) partial = true;
          const resolvedBy = node.resolvedBy?.login;
          const firstCommentId = commentId(node.comments.nodes[0]?.fullDatabaseId);
          if (firstCommentId === undefined) partial = true;
          threads.push({
            resolved: node.isResolved,
            firstCommentId,
            ...(node.isResolved && resolvedBy !== undefined ? { resolvedBy } : {}),
            ...(node.id === undefined ? {} : { id: node.id }),
          });
        }
        more = list.pageInfo.hasNextPage;
        if (!more || list.pageInfo.endCursor === null) break;
        after = list.pageInfo.endCursor;
      }
      // Past the last page read, or a next page with no cursor to it: not every thread.
      if (partial || more) threads.partial = true;
      return threads;
    },
  };
}

const RESOLVE = `mutation ($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } }
}`;

const resolveReply = z.object({
  errors: z
    .array(z.object({ message: z.string(), type: z.string().optional() }).passthrough())
    .optional(),
});

/** GraphQL error types that mean the request will never succeed as it is. */
const PERMANENT_TYPES = new Set(["NOT_FOUND", "FORBIDDEN", "UNPROCESSABLE"]);

/**
 * A GraphQL request GitHub answered with errors (HTTP 200). `permanent` when it failed for good
 * (the thread is gone, the App may not resolve it), so retrying would fail the same way.
 * `refused` when that's for lack of permission.
 */
export class GraphQlError extends Error {
  readonly permanent: boolean;
  readonly refused: boolean;
  constructor(errors: readonly { message: string; type?: string | undefined }[]) {
    super(`GitHub GraphQL: ${errors.map((error) => error.message).join("; ")}`);
    this.name = "GraphQlError";
    this.refused = errors.some(
      (error) => error.type === "FORBIDDEN" || /resource not accessible/i.test(error.message),
    );
    this.permanent = errors.some(
      (error) =>
        (error.type !== undefined && PERMANENT_TYPES.has(error.type)) ||
        /resource not accessible|could not resolve to a node/i.test(error.message),
    );
  }
}

/** Resolves one review thread through GitHub GraphQL. Throws a `GraphQlError` on an error. */
export async function resolveReviewThread(graphql: GraphQl, threadId: string): Promise<void> {
  const reply = resolveReply.parse(await graphql(RESOLVE, { threadId }));
  const errors = reply.errors ?? [];
  if (errors.length > 0) throw new GraphQlError(errors);
}
