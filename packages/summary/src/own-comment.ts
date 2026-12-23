/** The hidden markers the poster and the control tasks put first or last in a comment. */
const MARKER = /^<!-- [\w:-]+ -->$/;

/** The blocks of ours that later reviews don't need, by the fixed lines that open them. */
const PROMPT = "<summary>🤖 Prompt for AI agents</summary>";
const BLOCKS: ReadonlySet<string> = new Set([
  PROMPT,
  "<summary>Files</summary>",
  "<summary>Walkthrough</summary>",
  "<summary>Run details</summary>",
]);

/**
 * One of LGTMoose's own comments as its models read it back: without its hidden marker, the
 * summary's collapsed tables and the prompt for AI agents (NIC-1640). They're matched by the
 * whole lines the renderers write, since a finding's code spans and a path can hold `<!--` or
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
    } else {
      kept.push(line);
    }
  }
  return kept.join("\n").trim();
}
