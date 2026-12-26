import { CHECK_NAME, VERIFY_APP_RESERVED_NAMES } from "@lgtmoose/config";
import { LEARNING_KINDS, type LearningKind, type LearningProposal } from "@lgtmoose/learnings";

/**
 * `@lgtmoose` commands in PR comments: finding them in a comment body and parsing each one.
 * Pure: no GitHub and no database. The body is a person's comment, so it's untrusted text;
 * nothing here acts on it, it only says which command was asked for.
 *
 * A command is a mention of the App's bot (`@<slug>` or `@<slug>[bot]`), or of one of the
 * deployment's `commandAliases` (NIC-1119), outside code (fenced blocks and inline spans) and
 * quotes (`>` lines), followed by the command on the same line. Which handle was used never
 * changes what a command may do: that depends on who wrote the comment.
 */

/** The name the docs use for the bot. A deployment's App may be called something else. */
export const DOCS_HANDLE = "lgtmoose";

/** The most commands one comment can carry; later mentions are ignored. */
export const MAX_COMMANDS = 5;

export type Command =
  | { name: "help" }
  /** `rest`: a "Re-run" of an incomplete review, which may read only what it missed (NIC-2568). */
  | { name: "review"; full: boolean; rest?: true }
  | { name: "pause" }
  | { name: "resume" }
  /** `explain`: in a finding's thread, or with `path:line`. */
  | { name: "explain"; at?: { path: string; line: number } }
  | { name: "learn"; text: string }
  | { name: "forget"; id: string }
  /**
   * `override <check>`: a failed named check no longer counts, while its question and mode stay
   * the same. The name may be in a code span.
   */
  | { name: "override"; check: string }
  /** `approve <id>`: makes a pending learning active. */
  | { name: "approve"; id: string }
  | { name: "learnings" }
  | { name: "ignore" }
  /** In a declined finding's thread: learn not to raise findings like it here (NIC-1081). */
  | { name: "remember" }
  /** `verify-plan`: posts the head's verification plan (NIC-1284), on a repo that opted in. */
  | { name: "verify_plan" }
  /**
   * `verify`: asks for a verify run (NIC-1319), which starts the PR's own app and tests it, where
   * the deployment and the base branch both opted in. Not `verify-plan`, which runs nothing.
   * `verify <app>` names one app of `verify.apps` (NIC-1873), lowercased: only its run starts.
   */
  | { name: "verify_run"; app?: string }
  | DeclineCommand
  /** Anything else: answered with the help text. */
  | { name: "unknown"; word: string };

/**
 * `decline <scenario-id> <reason>`, or `decline <app>/<scenario-id> <reason>` with `verify.apps`:
 * declines a verify finding (NIC-1397). No `reason` when none was given.
 */
export interface DeclineCommand {
  name: "decline";
  scenario: string;
  app?: string;
  reason?: string;
}

/** Blanks out fenced code blocks, inline code spans and quoted lines, keeping line breaks. */
export function withoutCodeAndQuotes(body: string): string {
  return blankCodeAndQuotes(body, false);
}

/**
 * `withoutCodeAndQuotes`, or with `keepWidth` each blanked character a space, so every offset in
 * the result is the same offset in the body (with its line breaks as `\n`).
 */
function blankCodeAndQuotes(body: string, keepWidth: boolean): string {
  const blank = (text: string) => (keepWidth ? " ".repeat(text.length) : "");
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== undefined) {
      // Inside a fence until a line of the same kind, at least as long.
      if (
        opener?.[1] !== undefined &&
        opener[1][0] === fence[0] &&
        opener[1].length >= fence.length
      ) {
        fence = undefined;
      }
      out.push(blank(line));
      continue;
    }
    if (opener?.[1] !== undefined) {
      fence = opener[1];
      out.push(blank(line));
      continue;
    }
    if (/^\s*>/.test(line)) {
      out.push(blank(line));
      continue;
    }
    // Inline code: a run of backticks up to the same run.
    out.push(line.replace(/(`+)[^`]*?\1/g, (span) => (keepWidth ? blank(span) : " ")));
  }
  return out.join("\n");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
}

/** The handles a comment may address: the App's slug and the aliases, without duplicates. */
function handlesOf(handles: string | readonly string[]): string[] {
  const list = typeof handles === "string" ? [handles] : handles;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const handle = raw.trim();
    const key = handle.toLowerCase();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(handle);
  }
  return out;
}

/**
 * The text after each mention of the bot, one entry per mention, up to `MAX_COMMANDS`. A
 * mention is `@<handle>` or `@<handle>[bot]`, for the App's slug or an alias, and not part of
 * a longer name or an email address.
 */
export function mentions(body: string, handles: string | readonly string[]): string[] {
  return mentionsWithLine(body, handles).map((mention) => mention.text);
}

/**
 * `mentions`, each with `raw`: the same text after the mention as the body has it, code spans
 * kept. `override` reads it for a check name written in a code span, and `verify` to refuse one.
 * `leads`: nothing but whitespace comes before the mention on its line.
 */
function mentionsWithLine(
  body: string,
  handles: string | readonly string[],
): { text: string; raw: string; leads: boolean }[] {
  const names = handlesOf(handles);
  if (names.length === 0) return [];
  const text = withoutCodeAndQuotes(body);
  const normalized = body.replace(/\r\n?/g, "\n");
  const aligned = blankCodeAndQuotes(body, true);
  // Longest first, so `@lgtmoose-acme` is never read as `@lgtmoose` followed by `-acme`.
  const alternation = [...names]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const pattern = new RegExp(
    `(?<![\\w@.-])@(?:${alternation})(?:\\[bot\\])?(?![\\w-])([^\\n]*)`,
    "gi",
  );
  // The same matches in the same order: the two blankings differ only in how many spaces.
  const at = [...aligned.matchAll(pattern)].map((match) => ({
    start: match.index + match[0].length - (match[1] ?? "").length,
    before: normalized.slice(normalized.lastIndexOf("\n", match.index) + 1, match.index),
  }));
  const found: { text: string; raw: string; leads: boolean }[] = [];
  for (const [i, match] of [...text.matchAll(pattern)].entries()) {
    const start = at[i]?.start;
    const raw =
      start === undefined
        ? ""
        : normalized.slice(start, normalized.indexOf("\n", start) + 1 || undefined).trim();
    found.push({ text: (match[1] ?? "").trim(), raw, leads: at[i]?.before.trim() === "" });
    if (found.length === MAX_COMMANDS) break;
  }
  return found;
}

/** `override` and a code span right after it: the span's backticks, its text, and what follows. */
const OVERRIDE_SPAN = /^[,:]?\s*override\s+(`+)([^`]*?)\1(.*)$/is;

/**
 * `decline` on the raw line: a scenario ID as the run's comment shows it (lowercase kebab-case,
 * maybe in a code span), with its app before a `/` when there is one, then the reason. The ID ends
 * at a space or a `:`, so "decline this, it's fine" names nothing.
 */
const DECLINE =
  /^[,:]?\s*[Dd]ecline\s+(`?)(?:([a-z][a-z0-9-]{0,31})\/)?([a-z0-9][a-z0-9-]{0,63})\1(?:\s*:|\s|$)(.*)$/;

/** `decline`, from a line `DECLINE` matches; else undefined. A reason needs a letter or digit. */
function declineOf(raw: string): DeclineCommand | undefined {
  const [, , app, scenario, rest = ""] = DECLINE.exec(raw) ?? [];
  if (scenario === undefined) return undefined;
  const reason = rest.trim();
  return {
    name: "decline",
    scenario,
    ...(app === undefined ? {} : { app }),
    ...(/[\p{L}\p{N}]/u.test(reason) ? { reason } : {}),
  };
}

const notOverride: Command = { name: "unknown", word: "override" };

/**
 * `verify` on the raw line: nothing after it but, optionally, one app's name (NIC-1873), then
 * whitespace and one `.`, `!` or `?`. The name is as `verify.apps` allows one (`VERIFY_APP_NAME`),
 * in any case; `plan` and `all`, which no app may be called, aren't names here.
 */
const VERIFY_ALONE = /^[,:]?\s*verify(?:\s+([a-z][a-z0-9-]{0,31}))?\s*[.!?]?\s*$/i;

/** `verify`, or `verify <app>`, from a line `VERIFY_ALONE` matches; else undefined. */
function verifyRunOf(line: string): Command | undefined {
  const match = VERIFY_ALONE.exec(line);
  if (match === null) return undefined;
  const app = match[1]?.toLowerCase();
  if (app === undefined) return { name: "verify_run" };
  return VERIFY_APP_RESERVED_NAMES.includes(app) ? undefined : { name: "verify_run", app };
}

/**
 * The command after a mention, from its text with code blanked (`text`) and as the body has it
 * (`raw`). `verify` reads `raw` only to refuse anything after it, a code span or more punctuation
 * too. `override` reads `raw`: with a code span right after it, the check's name is the span's
 * text, and nothing but one `.`, `!` or `?` may follow ("override `migration-rollback`").
 * Otherwise the raw line must read as the same command as the blanked one: a code span elsewhere
 * on the line, blanked out of `text`, would make them differ ("override a `b`"). Any other
 * `override` is refused as unknown, never read as some other check.
 * `decline` is read from `raw`, for its ID and reason with their code spans, and only when the
 * mention starts its line (`leads`): inside a sentence it's unknown, as before it was a command.
 */
function commandOf(text: string, raw: string, leads: boolean): Command {
  const command = parseCommand(text);
  if (command.name === "unknown" && command.word === "decline") {
    return (leads ? declineOf(raw) : undefined) ?? command;
  }
  // `verify` takes nothing after it but an app's name, code spans included: "verify `plan`"
  // gets help, not a run, and the raw line must name the same app as the blanked one.
  if (command.name === "verify_run") {
    const plain = verifyRunOf(raw);
    return plain?.name === "verify_run" && plain.app === command.app
      ? command
      : { name: "unknown", word: "verify" };
  }
  if (command.name !== "override" && !(command.name === "unknown" && command.word === "override")) {
    return command;
  }
  const span = OVERRIDE_SPAN.exec(raw);
  if (span !== null) {
    const name = (span[2] ?? "").trim().toLowerCase();
    return CHECK_NAME.test(name) && /^\s*[.!?]?\s*$/.test(span[3] ?? "")
      ? { name: "override", check: name }
      : notOverride;
  }
  const plain = parseCommand(raw);
  return command.name === "override" && plain.name === "override" && plain.check === command.check
    ? command
    : notOverride;
}

/** A learning's ID as `learnings` lists it (a UUID); the store says whether it exists. */
const LEARNING_ID = /^[0-9a-z][0-9a-z-]{0,63}$/i;

/** One command from the text after a mention. Empty text is `help`. */
export function parseCommand(text: string): Command {
  const trimmed = text.trim().replace(/^[,:]\s*/, "");
  const learn = /^learn(?:\s*:\s*|\s+)([\s\S]+)$/i.exec(trimmed);
  if (learn?.[1] !== undefined && learn[1].trim() !== "") {
    return { name: "learn", text: learn[1].trim() };
  }
  const words = trimmed.split(/\s+/).filter((word) => word !== "");
  // Keywords match without trailing punctuation: "ignore, it's fine" and "review!" count.
  const [first = "", second = "", third] = words.map((word) =>
    word.toLowerCase().replace(/[,.;:!?]+$/, ""),
  );
  switch (first) {
    case "":
    case "help":
      return { name: "help" };
    case "review":
      return { name: "review", full: false };
    case "full":
      return second === "review"
        ? { name: "review", full: true }
        : { name: "unknown", word: first };
    case "pause":
      return { name: "pause" };
    case "resume":
      return { name: "resume" };
    case "learnings":
      return { name: "learnings" };
    case "ignore":
      return { name: "ignore" };
    case "remember":
      return { name: "remember" };
    case "verify-plan":
      return { name: "verify_plan" };
    case "verify":
      // Nothing after it but an app's name and one `.`, `!` or `?`: `verify plan`, likely meant
      // as verify-plan, gets help, not a run, and so does punctuation that would strip to nothing
      // (`verify . plan`).
      return verifyRunOf(trimmed) ?? { name: "unknown", word: first };
    case "forget":
    case "approve": {
      const id = words[1] ?? "";
      return LEARNING_ID.test(id) && third === undefined
        ? { name: first, id: id.toLowerCase() }
        : { name: "unknown", word: first };
    }
    case "override": {
      // Without trailing punctuation, like the keywords: "override migration-rollback." counts.
      const name = second;
      return CHECK_NAME.test(name) && third === undefined
        ? { name: "override", check: name }
        : { name: "unknown", word: first };
    }
    case "explain": {
      const where = words[1];
      if (where === undefined) return { name: "explain" };
      const at = /^(.+):(\d{1,7})$/.exec(where);
      const line = at?.[2] === undefined ? Number.NaN : Number(at[2]);
      return at?.[1] !== undefined && line > 0
        ? { name: "explain", at: { path: at[1].replace(/^\.\//, ""), line } }
        : { name: "unknown", word: "explain" };
    }
    default:
      return { name: "unknown", word: first };
  }
}

/**
 * Every command in a comment body, in order. `handles` is the App's slug, or the slug followed
 * by the deployment's aliases.
 */
export function parseCommands(body: string, handles: string | readonly string[]): Command[] {
  return mentionsWithLine(body, handles).map(({ text, raw, leads }) => commandOf(text, raw, leads));
}

/**
 * Whether a comment may be more than talk: `mentions` finds nothing in a body without an `@`,
 * whatever the App is called. For the reconciler, which knows neither its slug nor its aliases.
 */
export function mayMention(body: string): boolean {
  return body.includes("@");
}

/**
 * Whether any mention of `handles` in the body is followed by a whole command
 * (`isWholeCommand`), `override` with its name in a code span included, and an `override` the
 * raw line disagrees with excluded. `verify` counts only as `parseCommands` reads it: alone on
 * the raw line (`VERIFY_ALONE`), so "verify `plan`" and "verify.." aren't commands.
 */
export function hasWholeCommand(body: string, handles: string | readonly string[]): boolean {
  return mentionsWithLine(body, handles).some(({ text, raw, leads }) => {
    const read = commandOf(text, raw, leads);
    if (read.name === "decline") return read.reason !== undefined;
    // `verify` as its own word (not verify-plan), however isWholeCommand would trim it.
    if (/^[,:]?\s*verify(?![\w-])/i.test(text)) return read.name === "verify_run";
    if (parseCommand(text).name !== "override" && !/^[,:]?\s*override\b/i.test(text)) {
      return isWholeCommand(text);
    }
    if (read.name !== "override") return false;
    return OVERRIDE_SPAN.test(raw) || isWholeCommand(text);
  });
}

/**
 * Whether a comment that has no command for this App looks meant for it (NIC-1119): `@lgtmoose`,
 * the handle the docs use, followed by a whole, well-formed command, where this App is called
 * something else and `lgtmoose` isn't one of its aliases. Its author gets one hint per PR with
 * the real handle.
 */
export function addressesDocsHandle(body: string, handles: readonly string[]): boolean {
  if (handlesOf(handles).some((handle) => handle.toLowerCase() === DOCS_HANDLE)) return false;
  return hasWholeCommand(body, DOCS_HANDLE);
}

/**
 * Whether the text after a mention is a whole command, as `parseCommand` reads it, with nothing
 * else on the line: "review", "full review", "approve <id>", "explain src/a.ts:3", "learn: <text>".
 * One trailing `.`, `!` or `?` is allowed, also after a space. "Thanks @lgtmoose!" (nothing),
 * "@lgtmoose help me see why…" and "cc @lgtmoose: review of this is in #12" (more words than the
 * command takes) aren't. Nor is "learn from this": `parseCommand` reads `learn` with a space as
 * the command too, but in a sentence only the `learn:` form says it's one.
 */
export function isWholeCommand(text: string): boolean {
  const trimmed = text
    .trim()
    .replace(/^[,:]\s*/, "")
    .replace(/[.!?]$/, "")
    .trim();
  if (trimmed === "") return false;
  const command = parseCommand(trimmed);
  // `learn:` takes the rest of the line as its text; it needs the colon and some text.
  if (command.name === "learn") return /^learn\s*:\s*\S/i.test(trimmed);
  const words = trimmed.split(/\s+/);
  switch (command.name) {
    case "unknown":
      return false;
    case "review":
      return words.length === (command.full ? 2 : 1);
    case "forget":
    case "approve":
    case "override":
      return words.length === 2;
    case "explain":
      return words.length === (command.at === undefined ? 1 : 2);
    case "verify_run":
      return words.length === (command.app === undefined ? 1 : 2);
    default:
      return words.length === 1;
  }
}

/** The one-time hint for a comment `addressesDocsHandle` matched: the handle that works here. */
export function handleHint(slug: string): string {
  return `Commands here use \`@${slug}\`, not \`@${DOCS_HANDLE}\`. For example, \`@${slug} review\`; \`@${slug} help\` lists them all.`;
}

/** A tag `learningProposal` reads at the start of a `learn:` text. */
export type LearnTag = "path" | "org" | "kind" | "category";

/**
 * The reply to a `learn:` that repeats a tag: one learning has one path, kind and category.
 */
export function repeatedTagReply(tag: LearnTag): string {
  const send = tag === "org" ? "Send `[org]` once" : `Send one learning per ${tag}`;
  return `Not learned: the \`[${tag}]\` tag is repeated, and a learning takes each tag at most once. ${send}.`;
}

/**
 * A `learn:` text as a proposal. By default a repo-wide `convention`. Leading tags narrow or
 * widen it, each at most once: `[path <glob>]`, `[org]`, `[kind <kind>]` and
 * `[category <name>]`. A tag read twice is `{ repeatedTag }`, refused rather than keeping the
 * last one (NIC-1818). Unknown tags are left in the text. The policy (`proposeLearning`)
 * validates the result and decides whether it's active; who proposed it comes from GitHub.
 */
export function learningProposal(text: string): LearningProposal | { repeatedTag: LearnTag } {
  let rest = text.trim();
  const seen = new Set<LearnTag>();
  let kind: LearningKind = "convention";
  let category: string | undefined;
  let scope: LearningProposal["scope"] = { level: "repo" };
  for (;;) {
    const tag = /^\[(\w+)(?:\s+([^\]]+))?\]\s*/.exec(rest);
    if (tag === null) break;
    const [whole, name = "", value] = tag;
    const key = name.toLowerCase();
    const arg = value?.trim();
    if (key === "org" && arg === undefined) {
      scope = { level: "org" };
    } else if (key === "path" && arg !== undefined && arg !== "") {
      scope = { level: "path", pathGlob: arg.replace(/^\.\//, "") };
    } else if (
      key === "kind" &&
      arg !== undefined &&
      (LEARNING_KINDS as readonly string[]).includes(arg.toLowerCase())
    ) {
      kind = arg.toLowerCase() as LearningKind;
    } else if (key === "category" && arg !== undefined) {
      category = arg.toLowerCase();
    } else {
      break;
    }
    const tagName = key as LearnTag;
    if (seen.has(tagName)) return { repeatedTag: tagName };
    seen.add(tagName);
    rest = rest.slice(whole.length);
  }
  return { kind, text: rest, ...(category === undefined ? {} : { category }), scope };
}

/**
 * The help text, for `help` and unknown commands. `verifyRuns`: the deployment turned verify runs
 * on, so `verify` is listed. Off (the default), the list is as it was before verify runs.
 */
export function helpText(slug: string, options: { verifyRuns?: boolean } = {}): string {
  const at = `@${slug}`;
  return [
    `Commands for ${at}, one per line:`,
    "",
    "| Command | What it does |",
    "| --- | --- |",
    `| \`${at} review\` | Reviews the latest commit, if it hasn't been reviewed. |`,
    `| \`${at} full review\` | Reviews the whole PR again, ignoring earlier reviews. Leave it for last: after fixes, a push or \`review\` reads only the changes. |`,
    `| \`${at} pause\` | Stops automatic reviews on this PR (needs write access). |`,
    `| \`${at} resume\` | Starts automatic reviews again (needs write access). |`,
    `| \`${at} explain\` | In a finding's thread, or \`explain path:line\`: explains that finding. For the PR's author or someone with write access, a model answers in a later run. |`,
    `| \`${at} ignore\` | In a finding's thread: declines it. Blocking findings need someone with write access other than the PR's author. |`,
    `| \`${at} remember\` | In a declined finding's thread: learns not to raise findings like it in this repo. Applied at once with write access, otherwise pending. Never for protected categories. |`,
    `| \`${at} learn: <text>\` | Proposes a learning for this repo. It doesn't close an open finding or clear a hold on approval. Tags: \`[path <glob>]\`, \`[org]\`, \`[kind <kind>]\`, \`[category <name>]\`. Applied at once with write access, otherwise pending. |`,
    `| \`${at} verify-plan\` | Posts a suggested plan to confirm the latest commit works, where the repo turned on \`verify_plan\`. A plan, not a result: nothing in it was run. For the PR's author or someone with write access. |`,
    ...(options.verifyRuns === true
      ? [
          `| \`${at} verify\` | Asks for a verify run: starts this PR's app with the named environment from \`verify:\` on the base branch and tests it. With \`verify.apps\`, one run for each app the PR changes, or \`verify <app>\` for one app. Needs write access, a branch from this repository, and a repository the deployment lists. When the run ends, a comment on the PR says whether it passed, failed or was blocked, and lists the failed and blocked scenarios. |`,
          `| \`${at} decline <scenario-id> <reason>\` | At the start of a line in a comment on the PR: declines a verify run's finding, by the ID in the run's comment (\`<app>/<scenario-id>\` with \`verify.apps\`). Needs write access. The PR's author can decline a blocking one only when \`decline.blocking_by\` lets them. |`,
        ]
      : []),
    `| \`${at} learnings\` | Lists the learnings that apply to this PR. |`,
    `| \`${at} approve <id>\` | Makes a pending learning active (needs write access, or an org owner for org-wide ones). |`,
    `| \`${at} forget <id>\` | Retires a learning (needs write access, or an org owner for org-wide ones). |`,
    `| \`${at} override <check>\` | A failed named check no longer counts, while its question and mode stay the same. Needs write access. The PR's author can only when they may decline a blocking finding. |`,
    `| \`${at} help\` | Shows this list. |`,
  ].join("\n");
}
