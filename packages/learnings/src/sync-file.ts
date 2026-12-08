import { LEARNING_KINDS, type Learning, type LearningKind } from "./store.js";

/**
 * The learnings sync file (NIC-838): a repository's own active learnings, written by LGTMoose into
 * `.lgtmoose/learnings.md` on its sync branch, so people can review them in a PR and retire one
 * by deleting it. The file is rendered the same way every time from the same learnings, so an
 * unchanged set gives an unchanged file. Each learning's ID is in an HTML comment before it.
 * Org-wide learnings are left out: they come from the org's other repositories, which may be
 * private, and the file may be committed to a public one.
 * What comes back from a merged PR is untrusted: `learningIdsInFile` only reads IDs, and the
 * caller only retires IDs it wrote itself that are missing from it.
 */

/** Where the sync writes the file, from the repository's root. */
export const LEARNINGS_FILE_PATH = ".lgtmoose/learnings.md";

const KIND_TITLES: Record<LearningKind, string> = {
  accepted_pattern: "Accepted patterns",
  correction: "Corrections",
  convention: "Conventions",
  scoping: "Scoping",
};

/** A learning ID as the marker holds it: a UUID from Postgres, or a test store's ID. */
const ID = "[a-z0-9][a-z0-9-]{0,63}";
const MARKER = new RegExp(`<!--\\s*learning:(${ID})\\s*-->`, "g");
const WHOLE_ID = new RegExp(`^${ID}$`);

/**
 * Whether a marker can hold this learning ID. One it can't would never be read back from the
 * file, so the sync never records it, and never retires it.
 */
export function isLearningMarkerId(id: string): boolean {
  return WHOLE_ID.test(id);
}

/**
 * Text inside a code span, where GitHub shows `&lt;` literally: only `<!--` and `-->` are broken
 * up, with a zero-width space, so the text can't open or close a comment or make a marker.
 */
function codeText(text: string): string {
  let out = text;
  for (let before = ""; before !== out;) {
    before = out;
    out = out.replace(/<!--/g, "<!\u200B--").replace(/-->/g, "--\u200B>");
  }
  return out;
}

/** Outside code spans, `&` and `<` are escaped. */
const plainText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/**
 * One line of untrusted text: whitespace folded, so it can't start a heading or a list item of
 * its own, and escaped so it can't start an HTML comment, hide the lines after it, or make a
 * marker of its own. Outside code spans `&` and `<` are escaped; inside one (a run of backticks
 * closed by a run of the same length, as Markdown reads it) they're kept, so `Array<string>`
 * shows as written, and only `<!--` and `-->` are broken up.
 */
function inline(text: string): string {
  const folded = text.replace(/\s+/g, " ").trim();
  let out = "";
  let at = 0;
  let plainFrom = 0;
  while (at < folded.length) {
    if (folded[at] !== "`") {
      at += 1;
      continue;
    }
    let run = 1;
    while (folded[at + run] === "`") run += 1;
    // A backtick after an odd number of backslashes is literal: it opens nothing.
    let slashes = 0;
    while (folded[at - 1 - slashes] === "\\") slashes += 1;
    const ticks = "`".repeat(run);
    let close = -1;
    if (slashes % 2 === 0) {
      for (let from = at + run; ;) {
        const found = folded.indexOf(ticks, from);
        if (found === -1) break;
        let end = found + run;
        while (folded[end] === "`") end += 1;
        if (end - found === run) {
          close = found;
          break;
        }
        from = end;
      }
    }
    if (close === -1) {
      at += run;
      continue;
    }
    out += plainText(folded.slice(plainFrom, at));
    out += ticks + codeText(folded.slice(at + run, close)) + ticks;
    at = close + run;
    plainFrom = at;
  }
  return out + plainText(folded.slice(plainFrom));
}

function sameRepo(a: string | undefined, b: string): boolean {
  return a !== undefined && a.toLowerCase() === b.toLowerCase();
}

/** Whether a learning belongs to `repo` itself (repo or path scope), not to its whole org. */
export function ownedBy(learning: Learning, repo: string): boolean {
  return sameRepo(learning.repo, repo);
}

/** The whole repository first, then path globs in order. */
function scopeOf(learning: Learning): { order: string; title: string } {
  if (learning.pathGlob === undefined) return { order: "0", title: "This repository" };
  return {
    order: `1${learning.pathGlob}`,
    // All of it in one code span: backticks dropped, whitespace folded, comments broken up.
    title: `Paths matching \`${codeText(learning.pathGlob.replace(/`/g, "").replace(/\s+/g, " ").trim())}\``,
  };
}

function entry(learning: Learning, repo: string, webUrl: string): string {
  const category = learning.category === undefined ? "" : ` (${inline(learning.category)})`;
  // Only a PR in this repository is linked: another repository's name could be private.
  const source =
    learning.sourcePr === undefined || !sameRepo(learning.sourceRepo, repo)
      ? ""
      : ` From [${learning.sourceRepo}#${learning.sourcePr}](${webUrl}/${learning.sourceRepo}/pull/${learning.sourcePr}).`;
  return `- <!-- learning:${learning.id} -->${category} ${inline(learning.text)}${source}`;
}

function byAge(a: Learning, b: Learning): number {
  const age = a.createdAt.getTime() - b.createdAt.getTime();
  if (age !== 0) return age;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * The file for `repo` from its active learnings: only its own (repo and path scope), grouped by
 * kind, then by scope, oldest first in each, with links to the PRs in it they came from.
 * Org-wide learnings, other repositories' and those that aren't active are left out.
 */
export function renderLearningsFile(
  repo: string,
  learnings: readonly Learning[],
  options: { webUrl?: string } = {},
): string {
  const webUrl = (options.webUrl ?? "https://github.com").replace(/\/+$/, "");
  const active = learnings.filter(
    (learning) => learning.status === "active" && ownedBy(learning, repo),
  );
  const lines = [
    "# LGTMoose learnings",
    "",
    "<!-- Written by LGTMoose's learnings sync. Each learning's ID is in the comment before it. -->",
    "",
    `This repository's active learnings, which LGTMoose reviews \`${repo}\` with. To retire one, delete its line in the sync PR and merge the PR. Org-wide learnings aren't listed here. Other edits aren't kept; the next sync writes each learning as it's stored.`,
  ];
  if (active.length === 0) lines.push("", "No active learnings.");
  for (const kind of LEARNING_KINDS) {
    const ofKind = active.filter((learning) => learning.kind === kind);
    if (ofKind.length === 0) continue;
    lines.push("", `## ${KIND_TITLES[kind]}`);
    const scopes = new Map<string, { title: string; learnings: Learning[] }>();
    for (const learning of ofKind) {
      const scope = scopeOf(learning);
      const group = scopes.get(scope.order) ?? { title: scope.title, learnings: [] };
      group.learnings.push(learning);
      scopes.set(scope.order, group);
    }
    for (const order of [...scopes.keys()].sort()) {
      const group = scopes.get(order);
      if (group === undefined) continue;
      lines.push("", `### ${group.title}`, "");
      for (const learning of group.learnings.sort(byAge)) lines.push(entry(learning, repo, webUrl));
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Each learning a sync file lists, by ID: its line and the kind and scope headings it's under.
 * Only lines with a marker count, so headings left empty and the "No active learnings." line
 * don't.
 */
function listedLearnings(text: string): Map<string, string> {
  const listed = new Map<string, string>();
  let kind = "";
  let scope = "";
  for (const line of text.split("\n").map((part) => part.trim())) {
    if (line.startsWith("### ")) scope = line;
    else if (line.startsWith("## ")) {
      kind = line;
      scope = "";
    } else {
      for (const match of line.matchAll(MARKER)) {
        listed.set(match[1] ?? "", `${kind}\n${scope}\n${line}`);
      }
    }
  }
  return listed;
}

/**
 * Whether two sync files list the same learnings, each with the same line under the same
 * headings: what a sync would change. The rest of the file (the intro, empty headings, "No
 * active learnings.") doesn't count, so a merged file that only lost a heading with its last
 * line is the same as the one rendered without it.
 */
export function sameLearnings(a: string, b: string): boolean {
  const left = listedLearnings(a);
  const right = listedLearnings(b);
  if (left.size !== right.size) return false;
  for (const [id, line] of left) if (right.get(id) !== line) return false;
  return true;
}

/**
 * The learning IDs in a sync file's markers, wherever they are in it. Untrusted input: only
 * the marker's ID is read, and an ID only keeps a learning, so a stray marker can never retire
 * one.
 */
export function learningIdsInFile(text: string): Set<string> {
  return new Set([...text.matchAll(MARKER)].map((match) => match[1] ?? "").filter(Boolean));
}
