import {
  SEVERITY_ICON,
  SEVERITY_TEXT,
  findingsPrompt,
  type Finding,
  type PromptFinding,
} from "@lgtmoose/core";
import { clip, codeSpan, paragraphs, proseWithCode } from "@lgtmoose/summary";

/** GitHub refuses comment and review bodies longer than this. */
export const GITHUB_BODY_LIMIT = 65_536;

/** A fence longer than any run of backticks in the text, so the text can't close it. */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * A suggestion block: replacement code GitHub offers to apply. The code is not escaped (it's
 * shown as code), but the fence is longer than any backtick run in it, so it can't end the block
 * early and add Markdown after it.
 */
export function suggestionBlock(code: string): string {
  const text = code.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  const fence = fenceFor(text);
  return `${fence}suggestion\n${text}\n${fence}`;
}

/** A finding's header line: severity icon and label, then its category as code. */
export function findingHeader(finding: Finding): string {
  const { severity } = finding;
  return `${SEVERITY_ICON[severity]} **${SEVERITY_TEXT[severity]}** · ${codeSpan(finding.rule_category)}`;
}

/** A finding's title, in bold, on a line of its own. */
export function findingTitle(finding: Finding): string {
  return `**${proseWithCode(clip(finding.title, 200))}**`;
}

/** The heading of a finding: the header line, then the title as its own paragraph. */
export function findingHeading(finding: Finding): string {
  return `${findingHeader(finding)}\n\n${findingTitle(finding)}`;
}

function promptFinding(finding: Finding): PromptFinding {
  return {
    path: finding.path,
    line: finding.line,
    startLine: finding.start_line,
    side: finding.side,
    severity: finding.severity,
    ruleCategory: finding.rule_category,
    title: finding.title,
    body: finding.body,
  };
}

/**
 * A collapsed "Prompt for AI agents" section (NIC-1640): `findingsPrompt` for the findings, in a
 * code block. The findings' text isn't escaped in it, since GitHub reads no Markdown, HTML,
 * mentions or references in code, but the fence is longer than any backtick run in it, so the
 * text can't end the block. The HTML lines hold only fixed text, and blank lines set the code
 * block apart from them, so it's Markdown and not part of the HTML block.
 */
export function agentPromptBlock(findings: readonly Finding[]): string {
  const text = findingsPrompt(findings.map(promptFinding));
  const fence = fenceFor(text);
  return [
    "<details>",
    "<summary>🤖 Prompt for AI agents</summary>",
    "",
    `${fence}text`,
    text,
    fence,
    "",
    "</details>",
  ].join("\n");
}

/**
 * An inline review comment for a finding: the header line (severity and category), the title,
 * the body as plain paragraphs, a suggestion block when the finding has one, and a collapsed
 * prompt for AI agents (`agentPromptBlock`). The title and body are model output about PR text,
 * so they are escaped: they can't add links, mentions, images or HTML. Their inline code spans
 * stay code (`proseWithCode`), which GitHub doesn't read Markdown in, and the body keeps its
 * lists (`paragraphs`). The prompt is left out when the comment would be too long with it.
 */
export function formatComment(finding: Finding, options: { suggestion?: boolean } = {}): string {
  const parts = [findingHeading(finding), paragraphs(finding.body)];
  if (options.suggestion !== false && finding.suggestion !== undefined) {
    parts.push(suggestionBlock(finding.suggestion));
  }
  const comment = parts.join("\n\n");
  const withPrompt = `${comment}\n\n${agentPromptBlock([finding])}`;
  return withPrompt.length <= GITHUB_BODY_LIMIT ? withPrompt : clip(comment, GITHUB_BODY_LIMIT);
}

/** `path:line` (or `path:start-end`), the path as code, for a finding listed in the review body. */
export function findingLocation(finding: Finding): string {
  const range =
    finding.start_line === undefined || finding.start_line === finding.line
      ? `${finding.line}`
      : `${finding.start_line}-${finding.line}`;
  const side = finding.side === "LEFT" ? " (old version)" : "";
  return `${codeSpan(finding.path)}:${range}${side}`;
}
