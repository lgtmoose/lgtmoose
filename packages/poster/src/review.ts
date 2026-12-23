import { SEVERITY_ICON, severityRank, type Finding, type ReviewEvent } from "@lgtmoose/core";
import { commentTarget, type CommentPosition, type FileDiff } from "@lgtmoose/git";
import { MAX_MARKER_LENGTH } from "@lgtmoose/summary";
import { clip, htmlText, paragraphs } from "@lgtmoose/summary";
import {
  GITHUB_BODY_LIMIT,
  agentPromptBlock,
  findingHeader,
  findingLocation,
  findingTitle,
  formatComment,
} from "./format.js";

/** One inline comment in a review, as GitHub's "create a review" API takes it. */
export interface ReviewComment extends CommentPosition {
  body: string;
}

export interface ReviewInput {
  event: ReviewEvent;
  /** Findings to post inline (see `placeFindings` in @lgtmoose/roles). */
  inline: readonly Finding[];
  /** Findings that can't go inline: listed in the review body as `path:line`. */
  outsideDiff: readonly Finding[];
  /** The PR's files, for the comment positions. */
  files: readonly FileDiff[];
  /** Most nits posted in one review (`gate.nit_cap`). The rest are counted, not posted. */
  nitCap: number;
  /**
   * `gate.nits: collapsed` (NIC-2115): every nit goes in one collapsed block in the body, none
   * inline. Left out, nits are placed like any other finding.
   */
  collapseNits?: boolean;
  /**
   * A line for the top of the review body, above the sentence that says what the review means:
   * the summary's headline (`renderHeadline` in @lgtmoose/summary), with the decision, the open
   * findings and what the run covered.
   */
  intro?: string;
  /**
   * A sentence after the one that says what the review means: why the review didn't approve
   * (`renderHeld` in @lgtmoose/summary, NIC-1715), with the open money or security findings
   * that hold it (`renderGuardedHeld`, NIC-1766), or on an approval,
   * the CI checks that failed on the head (`renderFailedChecks`, NIC-1716). The summary comment
   * is edited in place, so the review states its own reason.
   */
  held?: string;
  /**
   * Text for a hidden HTML comment at the end of the body, so the poster can find this review
   * again (say, the run's ID). Letters, digits, `-`, `_` and `:` only.
   */
  marker?: string;
}

export interface ReviewPayload {
  event: ReviewEvent;
  /** Never empty: GitHub refuses a COMMENT or REQUEST_CHANGES review without a body. */
  body: string;
  comments: ReviewComment[];
  /** The findings behind `comments`, in the same order. */
  commented: Finding[];
  /** Findings in the body: they can't go inline, or they're nits under `collapseNits`. */
  inBody: Finding[];
  /** Nits past `nitCap`, left out. */
  nitsLeftOut: number;
  /** Set when the body's nits are in one collapsed block, kept so a retry rebuilds it. */
  collapseNits?: true;
  /** The intro the body starts with, kept so a retry rebuilds the same body. */
  intro?: string;
  /** The hold or failed-checks sentence, kept for the same reason. */
  held?: string;
  /** The hidden marker at the end of the body, kept for the same reason. */
  marker?: string;
}

/** The hidden comment a marked review's body ends with. */
export function reviewMarkerComment(marker: string): string {
  if (marker.length > MAX_MARKER_LENGTH || !/^[\w:-]+$/.test(marker)) {
    throw new Error(`A marker is 1 to ${MAX_MARKER_LENGTH} letters, digits, -, _ and :.`);
  }
  return `<!-- ${marker} -->`;
}

function withMarker(body: string, marker: string | undefined): string {
  return marker === undefined ? body : `${body}\n\n${reviewMarkerComment(marker)}`;
}

/**
 * The sentence that says what the review means. A COMMENT review isn't always about comments:
 * decide() also posts one with no findings when the review didn't finish, approvals are off or
 * the head moved, so without findings it only says the PR wasn't approved, and why when the
 * caller gives the holds (`held`); without them, the summary comment says.
 */
function defaultIntro(event: ReviewEvent, findings: number, held: boolean): string {
  if (event === "APPROVE") return "LGTMoose found nothing that needs changing.";
  if (event === "REQUEST_CHANGES") {
    return "LGTMoose found problems that should be fixed before merging.";
  }
  if (findings > 0) return "LGTMoose left comments; none of them block the merge.";
  return held
    ? "LGTMoose reviewed this pull request and didn't approve it."
    : "LGTMoose reviewed this pull request and didn't approve it; the summary comment says why.";
}

/**
 * Keeps at most `cap` nits, in order, and every other finding. The cap counts nits across the
 * whole review, inline and in the body alike.
 */
function capNits(
  inline: readonly Finding[],
  outside: readonly Finding[],
  cap: number,
): { inline: Finding[]; outside: Finding[]; left: number } {
  let room = Math.max(0, cap);
  let left = 0;
  const keep = (finding: Finding) => {
    if (finding.severity !== "nit") return true;
    if (room > 0) {
      room -= 1;
      return true;
    }
    left += 1;
    return false;
  };
  // Inline nits are kept before body ones: they sit on the line they're about.
  const keptInline = inline.filter(keep);
  const keptOutside = outside.filter(keep);
  return { inline: keptInline, outside: keptOutside, left };
}

/** One finding as a body list item: where and the header line, then the title and the body. */
function bodyItem(finding: Finding): string {
  return `- ${findingLocation(finding)}: ${findingHeader(finding)}\n\n${indent(`${findingTitle(finding)}\n\n${paragraphs(finding.body)}`)}`;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .join("\n");
}

/** Room kept for the closing lines (more findings, nits left out) when the body is full. */
const TAIL_ROOM = 500;

/**
 * The line that opens a file's group in the body (NIC-1640): an open section whose summary
 * is the path, as an HTML `<code>` element, and how many of its findings are listed. Inside an
 * HTML block Markdown's backslash escapes don't apply, so the path is HTML-escaped
 * (`htmlText`), and GitHub links no mentions or references inside `<code>`.
 */
function groupOpening(path: string, listed: number): string {
  const count = `${listed} ${listed === 1 ? "finding" : "findings"}`;
  return `<details open>\n<summary><code>${htmlText(path)}</code> (${count})</summary>\n`;
}

const GROUP_CLOSING = "\n\n</details>";

/**
 * The collapsed block around the nits under `gate.nits: collapsed` (NIC-2115): fixed text and
 * how many nits it lists. Their file groups go inside it, as they'd go in the body.
 */
function nitsOpening(listed: number): string {
  return `<details>\n<summary>${SEVERITY_ICON.nit} ${listed} ${listed === 1 ? "nit" : "nits"}</summary>`;
}

/** The findings by path: files in the order their first finding comes, each in that order. */
function byPath(findings: readonly Finding[]): Finding[][] {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    const group = groups.get(finding.path);
    if (group === undefined) groups.set(finding.path, [finding]);
    else group.push(finding);
  }
  return [...groups.values()];
}

/** Each file's group of findings, open, as the body shows them. */
function fileGroups(listed: readonly Finding[]): string[] {
  return byPath(listed).map(
    (members) =>
      `${groupOpening(members[0]?.path ?? "", members.length)}\n${members.map(bodyItem).join("\n")}${GROUP_CLOSING}`,
  );
}

/**
 * The review body: the intro (the summary's headline, NIC-1639), the sentence that says what
 * the review means, findings that can't go inline grouped by file (most severe first, NIC-1640),
 * nits left out, and one collapsed prompt for AI agents covering every finding listed. Findings
 * are chosen most severe first, across files, while they fit under GitHub's limit; any that
 * don't are counted in a closing line rather than cut off silently. The prompt is added only when it fits after them: it's left out
 * before any finding is. With `collapseNits`, the nits are in a collapsed block of their own
 * after the other findings.
 */
export function reviewBody(
  event: ReviewEvent,
  inBody: readonly Finding[],
  nitsLeftOut: number,
  intro?: string,
  inlineCount = 0,
  held?: string,
  collapseNits = false,
): string {
  const lead = intro?.trim() ?? "";
  const reason = held?.trim() ?? "";
  const meaning = defaultIntro(event, inBody.length + inlineCount, reason !== "");
  const parts = [
    ...(lead === "" ? [] : [clip(lead, 2_000)]),
    reason === "" ? meaning : `${meaning} ${clip(reason, 1_000)}`,
  ];
  const room = GITHUB_BODY_LIMIT - TAIL_ROOM;
  let length = parts.join("\n\n").length;
  const listed: Finding[] = [];
  if (inBody.length > 0) {
    const sorted = [...inBody].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
    const isCollapsed = (finding: Finding) => collapseNits && finding.severity === "nit";
    const heading = "**Findings not shown inline**";
    const headed = !sorted.every(isCollapsed);
    if (headed) length += heading.length + 2;
    if (sorted.some(isCollapsed)) {
      length += nitsOpening(sorted.length).length + GROUP_CLOSING.length + 2;
    }
    // Chosen in severity order, so a less severe finding never takes the room of a more severe
    // one in another file; a file's frame is counted with its first finding (twice for a file
    // that's also in the collapsed nits).
    const framed = new Set<string>();
    for (const finding of sorted) {
      const item = bodyItem(finding);
      // Sized for every finding: the count a file lists can only be smaller.
      const group = `${isCollapsed(finding) ? "nits" : "body"}:${finding.path}`;
      const frame = framed.has(group)
        ? 0
        : groupOpening(finding.path, sorted.length).length + GROUP_CLOSING.length + 2;
      if (length + item.length + 1 + frame > room) break;
      framed.add(group);
      listed.push(finding);
      length += item.length + 1 + frame;
    }
    if (headed) {
      const shown = listed.filter((finding) => !isCollapsed(finding));
      parts.push([heading, ...fileGroups(shown)].join("\n\n"));
    }
    const nits = listed.filter(isCollapsed);
    if (nits.length > 0) {
      parts.push(`${[nitsOpening(nits.length), ...fileGroups(nits)].join("\n\n")}${GROUP_CLOSING}`);
    }
    const more = sorted.length - listed.length;
    if (more > 0) {
      parts.push(
        `…and ${more} more ${more === 1 ? "finding" : "findings"} that didn't fit in this review.`,
      );
    }
  }
  if (nitsLeftOut > 0) {
    parts.push(
      `${nitsLeftOut} more ${nitsLeftOut === 1 ? "nit was" : "nits were"} left out (the review posts at most \`gate.nit_cap\` nits).`,
    );
  }
  if (listed.length > 0) {
    const prompt = agentPromptBlock(listed);
    if (length + prompt.length + 2 <= room) parts.push(prompt);
  }
  return parts.join("\n\n");
}

/**
 * Builds the one review a run posts. Each inline finding gets a comment at the position
 * `commentTarget` gives; one whose lines aren't in a hunk of its file (or whose file isn't in
 * the PR) goes into the body as `path:line`, with the findings that were already outside the
 * diff. Nits past `nitCap` are counted and left out; with `collapseNits`, the rest go into the
 * body too, whatever their position. Suggestions are only offered on the new
 * version of a file, where GitHub can apply them.
 */
export function buildReview(input: ReviewInput): ReviewPayload {
  const files = new Map(input.files.map((file) => [file.path, file]));
  const capped = capNits(input.inline, input.outsideDiff, input.nitCap);
  const comments: ReviewComment[] = [];
  const commented: Finding[] = [];
  const inBody: Finding[] = [...capped.outside];
  const collapseNits = input.collapseNits === true;
  for (const finding of capped.inline) {
    if (collapseNits && finding.severity === "nit") {
      inBody.push(finding);
      continue;
    }
    const file = files.get(finding.path);
    const target =
      file === undefined
        ? undefined
        : commentTarget(file, finding.line, {
            side: finding.side,
            ...(finding.start_line === undefined ? {} : { startLine: finding.start_line }),
          });
    if (target === undefined || !target.inHunk) {
      inBody.push(finding);
      continue;
    }
    comments.push({
      ...target.position,
      body: formatComment(finding, { suggestion: finding.side === "RIGHT" }),
    });
    commented.push(finding);
  }
  return {
    event: input.event,
    body: withMarker(
      reviewBody(
        input.event,
        inBody,
        capped.left,
        input.intro,
        comments.length,
        input.held,
        collapseNits,
      ),
      input.marker,
    ),
    comments,
    commented,
    inBody,
    nitsLeftOut: capped.left,
    ...(collapseNits ? { collapseNits } : {}),
    ...(input.intro === undefined ? {} : { intro: input.intro }),
    ...(input.held === undefined ? {} : { held: input.held }),
    ...(input.marker === undefined ? {} : { marker: input.marker }),
  };
}

/**
 * The same review with every inline comment moved into the body, for when GitHub refuses a
 * comment position (HTTP 422 doesn't say which one).
 */
export function withCommentsInBody(payload: ReviewPayload): ReviewPayload {
  const inBody = [...payload.inBody, ...payload.commented];
  return {
    ...payload,
    body: withMarker(
      reviewBody(
        payload.event,
        inBody,
        payload.nitsLeftOut,
        payload.intro,
        0,
        payload.held,
        payload.collapseNits,
      ),
      payload.marker,
    ),
    comments: [],
    commented: [],
    inBody,
  };
}
