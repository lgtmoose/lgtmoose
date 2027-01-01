/** The hidden markers the poster and the control tasks put first or last in a comment. */
const MARKER = /^<!-- [\w:-]+ -->$/;

/** The blocks of ours that later reviews don't need, by the fixed lines that open them. */
const PROMPT = "<summary>🤖 Prompt for AI agents</summary>";
/** The PR's file mode changes (NIC-2327): information for people. */
export const FILE_MODES = "<summary>File modes</summary>";
const BLOCKS: ReadonlySet<string> = new Set([
  PROMPT,
  FILE_MODES,
  "<summary>Files</summary>",
  "<summary>Walkthrough</summary>",
  "<summary>Run details</summary>",
]);

/**
 * What comes before the recheck's own words (NIC-2353), last in a findings table row. The
 * word joiner in it is what no other text there can have beside a bare `*`: outside a code span
 * the `*` is escaped, and inside one invisible characters are dropped (`codeText`, `withCode`).
 */
export const RECHECK_SAID = "**The recheck\u2060 said**";
/**
 * Opens the line that says a large PR's full review comes last (NIC-2607). It's for people and
 * their agents, so later prompts don't get it: `trimOwnComment` drops the whole line.
 */
export const FULL_REVIEW_LAST = "- **Large PR, so the full review comes last.**";
/** Opens the line on the review an approval waits for, where it may read only some files (NIC-2610). */
export const ONE_MORE_REVIEW = "- **Approval waits for one more review.**";

/**
 * The line in a reply on a closed finding's thread that GitHub wouldn't let LGTMoose resolve
 * (NIC-2654). It asks a person to do something, so later prompts don't get it.
 */
export const THREAD_NOT_RESOLVED =
  "LGTMoose couldn't resolve this thread, so please resolve it by hand.";

const RECHECK_WORDS = / ?\*\*The recheck\u2060 said\*\* \(`[0-9a-f]+`\): .* \|$/;

/**
 * One of LGTMoose's own comments as its models read it back: without its hidden marker, the
 * summary's collapsed tables and the prompt for AI agents (NIC-1640), without the lines on when to
 * ask for a full review (`FULL_REVIEW_LAST`, `ONE_MORE_REVIEW`) or the one that asks a person to resolve
 * the thread (`THREAD_NOT_RESOLVED`), and without what a recheck said (NIC-2353): a model's
 * words, which no later one should take as fact. The blocks are matched by the whole lines the renderers write, since a finding's code spans and a path can hold `<!--` or
 * `</details>` within a line (NIC-1658). The prompt quotes the finding's body, which can have
 * `</details>` on a line of its own, so it ends at the comment's last one (NIC-1655). A block
 * that's never closed stays.
 *
 * Only for a comment by the App's own bot (`<slug>[bot]`): anyone can copy these lines, and
 * nobody else's text may be dropped for them.
 */
export function trimOwnComment(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").trim().split("\n");
  if (MARKER.test(lines[0] ?? "")) lines.shift();
  if (MARKER.test(lines.at(-1) ?? "")) lines.pop();
  const lastClose = lines.lastIndexOf("</details>");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const summary = lines[i + 1] ?? "";
    const opens = line === "<details>" || line === "<details open>";
    if (opens && i < lastClose && BLOCKS.has(summary)) {
      i = summary === PROMPT ? lastClose : lines.indexOf("</details>", i);
      // With the blank line after it, so a later prompt is the same as without the block.
      if (summary === FILE_MODES && lines[i + 1] === "") i += 1;
    } else if (
      !line.startsWith(FULL_REVIEW_LAST) &&
      !line.startsWith(ONE_MORE_REVIEW) &&
      line !== THREAD_NOT_RESOLVED
    ) {
      kept.push(line.startsWith("| ") ? line.replace(RECHECK_WORDS, " |") : line);
    }
  }
  return kept.join("\n").trim();
}
