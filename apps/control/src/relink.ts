import {
  matchReviewComments,
  reviewCommentPlace,
  type ListedReviewComment,
} from "@lgtmoose/poster";

/**
 * One of our findings on a PR with no review comment ID, at the place the run that last saved it
 * posted it, with that run's review (NIC-1815). Findings saved before NIC-1814 have none: the
 * comments were read where GitHub gives no line or side.
 */
export interface UnlinkedFinding {
  id: string;
  /** Open or outdated, and not yet tried: only those are linked. The rest only keep a place. */
  tracked: boolean;
  /** The review its run posted (`review_runs.review_id`). */
  reviewId: number;
  path: string;
  side: "LEFT" | "RIGHT";
  line: number;
}

/** A finding and the review comment it was posted as. */
export interface CommentLink {
  findingId: string;
  commentId: number;
}

/** What the re-link reads and writes. */
export interface RelinkPorts {
  /** The PR's findings with no comment ID whose run posted a review (`UnlinkedFinding`). */
  unlinked(): Promise<UnlinkedFinding[]>;
  /** The PR's review comments (`pullReviewComments`). Read only when a finding is unlinked. */
  comments(): Promise<ListedReviewComment[]>;
  /**
   * The App's bot login, `<slug>[bot]`; undefined, any bot's comments count (the review ID
   * still has to be ours).
   */
  bot(): Promise<string | undefined>;
  /**
   * Stores each link on a finding that still has no comment ID, when no finding on the PR has
   * that comment already. Returns how many it stored. The `tried` findings still without one
   * aren't tried again for that review (NIC-1821), unless it's so new its comments may be late.
   */
  link(links: readonly CommentLink[], tried: readonly string[]): Promise<number>;
}

const placeKey = (place: { reviewId: number; path: string; side: string; line: number }) =>
  `${place.reviewId}\u0000${place.path}\u0000${place.side}\u0000${place.line}`;

/**
 * Links the PR's open and outdated findings that have no review comment ID to the inline comment
 * their run's review posted for them (NIC-1815): the App's comment of that review at the
 * finding's path, side and line, matched as the poster matches them (`matchReviewComments`). A
 * place is left alone when it isn't one finding's and one comment's: two findings saved there
 * (one went in the review's body, say), or two comments. Returns how many it linked. A failed
 * read throws before anything is stored, so the next call tries again.
 */
export async function relinkFindings(ports: RelinkPorts): Promise<number> {
  const unlinked = await ports.unlinked();
  if (!unlinked.some((finding) => finding.tracked)) return 0;
  const bot = await ports.bot();
  const ours = (await ports.comments()).filter((comment) =>
    bot === undefined ? comment.user?.type === "Bot" : comment.user?.login === bot,
  );
  const findingsAt = Map.groupBy(unlinked, placeKey);
  const commentsAt = Map.groupBy(
    ours.flatMap((comment) => reviewCommentPlace(comment) ?? []),
    placeKey,
  );
  const wanted = unlinked.filter(
    (finding) =>
      finding.tracked &&
      findingsAt.get(placeKey(finding))?.length === 1 &&
      commentsAt.get(placeKey(finding))?.length === 1,
  );
  const ids = matchReviewComments(ours, wanted);
  const links = wanted.flatMap((finding, i) => {
    const commentId = ids[i];
    return commentId === undefined ? [] : [{ findingId: finding.id, commentId }];
  });
  const tried = unlinked.filter((finding) => finding.tracked).map((finding) => finding.id);
  return ports.link(links, tried);
}
