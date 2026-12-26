import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BOOTSTRAP_COMMENT_ID, type BootstrapCandidate } from "@lgtmoose/core";
import type { BootstrapSource } from "@lgtmoose/db";
import {
  checkBootstrapProposal,
  learningKey,
  redactSensitive,
  storeBootstrapLearning,
  type BootstrapProposal,
  type LearningStore,
} from "@lgtmoose/learnings";
import {
  batchInputSchema,
  batchOutputSchema,
  isTenantKeyId,
  readAttempts,
  runKeys,
  scanText,
  type BatchInput,
} from "@lgtmoose/pipeline";
import {
  BOOTSTRAPPER_TIER,
  bootstrapPromptTexts,
  buildBootstrapPrompt,
  type BootstrapComment,
} from "@lgtmoose/roles";
import {
  DEFAULT_CONVENTIONS,
  estimateCost,
  parseRepoConfigYaml,
  tierPrices,
} from "@lgtmoose/config";
import { trimOwnComment } from "@lgtmoose/summary";
import { z } from "zod";
import type { BootstrapStore } from "./bootstrap-store.js";
import { DOCS_HANDLE, hasWholeCommand, parseCommand } from "./commands.js";
import type { ControlDeps } from "./ports.js";
import { alertCaps, attemptSpend, capsFor, reserveSpend, runCost, spendAlerts } from "./spend.js";
import { batchModel, type PrepareOutput, type PrepareSettings } from "./prepare.js";
import type { Permission } from "./thread-policy.js";

/**
 * Learning from a repository's review history (NIC-1080). Someone asks on the dashboard, or with
 * `lgtmoose learnings bootstrap`; the reconciler starts a run of the review workflow for it,
 * with a bootstrap job instead of a PR:
 *
 * - **Prepare** (the control task, with the App's installation token) reads the merged PRs'
 *   review threads, newest PR first, keeps comments by people with write access and, in a thread
 *   one of them replied in, the rest of the thread as untrusted context (NIC-1236), holds out any
 *   the prompt-injection detector flags, redacts them, and writes them as fast-tier bootstrapper
 *   batches, as many as the cost cap allows. It also reads the repository's lint configs and
 *   CODEOWNERS, which become hints without a model.
 * - **The sandbox** runs the bootstrapper on each batch with no GitHub token and no checkout.
 *   Its output is `candidates`: proposals, nothing that acts.
 * - **Post** checks each candidate (two writers' comments of its batch, or a writer's reply and
 *   the comment it answers; the detector; the learnings write policy), dedupes it against the
 *   repository's learnings, and stores it as pending with its sources. Nothing becomes active
 *   without a person approving it.
 *
 * A run can be repeated: post dedupes, so a retried or second bootstrap doesn't store a learning
 * twice, and `resume` reads the PRs below the oldest one an earlier bootstrap read.
 */

export const BOOTSTRAP_DEFAULTS = {
  /** Merged PRs read, newest first. */
  maxPrs: 200,
  /** The most a request may ask for. */
  maxPrsLimit: 1000,
  /** The estimated model cost cap, in USD, unless the deployment sets `learnings.bootstrapMaxCostUsd`. */
  maxCostUsd: 5,
  /**
   * What a request without its own cap records: more than any deployment's cap, which the
   * prepare step applies (the lower of the two).
   */
  maxCostUsdLimit: 1000,
} as const;

/**
 * What one bootstrapper batch is estimated to cost before it runs: a fast-tier call on about
 * 30,000 characters of comments, generously. The cap keeps the run to `maxCostUsd / this`
 * batches; post records what the batches reported.
 */
export const BOOTSTRAP_BATCH_ESTIMATE_USD = 0.05;

/** The longest a bootstrapper batch may take. */
export const BOOTSTRAP_TIMEOUT_MS = 10 * 60_000;

/** Comments per batch, and their characters, so a prompt stays small. */
const COMMENTS_PER_BATCH = 60;
const CHARS_PER_BATCH = 30_000;
/** A comment's text kept in the prompt; and shorter than this, it says too little to learn from. */
const MAX_COMMENT_CHARS = 1_500;
const MIN_COMMENT_CHARS = 20;
/** A comment's body read at most: longer ones are clipped before anything else. */
const MAX_BODY_CHARS = 65_536;
/** A bot's or LGTMoose's comment, kept as context, needs only this many characters. */
const MIN_CONTEXT_COMMENT_CHARS = 5;
/**
 * A context comment's text kept in the prompt (NIC-1236): bots write long comments, and only
 * the gist of what a writer answered is needed. Clipped like any comment, and counted in
 * `CHARS_PER_BATCH`, so a batch's size and its cost estimate hold.
 */
const MAX_CONTEXT_CHARS = 1_000;
/**
 * Comments read from one review thread, oldest first. With the clips above, a thread always
 * fits one batch, which it's kept in whole.
 */
const MAX_THREAD_COMMENTS = 12;
/** The most learnings one bootstrap stores, so a person can still read them all. */
export const MAX_PROPOSED = 50;

/** A bootstrap job, the execution input the reconciler starts it with. */
export const bootstrapJobSchema = z.object({
  bootstrapId: z.uuid(),
  installationId: z.number().int().positive(),
  tenantId: z.string().refine(isTenantKeyId, "not a tenant ID").optional(),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "use owner/name"),
});

export type BootstrapJob = z.infer<typeof bootstrapJobSchema>;

/** Whether an execution's input is a bootstrap job rather than a review job. */
export function isBootstrapInput(input: unknown): boolean {
  return typeof input === "object" && input !== null && "bootstrapId" in input;
}

/** A review comment on a merged PR, as GitHub has it. Its body is untrusted. */
export interface HistoryComment {
  id: number;
  pr: number;
  author: string;
  authorIsBot: boolean;
  body: string;
  url: string;
  /** The file, for an inline comment. */
  path?: string;
  /** On an inline reply, its thread's first comment (GitHub's `in_reply_to_id`). */
  inReplyTo?: number;
  /** A submitted review's body: never part of a thread. */
  review?: boolean;
}

/** GitHub for one installation, as a bootstrap reads it. */
export interface BootstrapGitHub {
  /** Merged PR numbers, newest first, below `before` when it's set, at most `limit`. */
  mergedPulls(repo: string, options: { before?: number; limit: number }): Promise<number[]>;
  /** A PR's inline review comments, oldest first, and submitted reviews' bodies. */
  comments(repo: string, pr: number): Promise<HistoryComment[]>;
  /** A login's permission on the repository; `none` when unread. */
  permission(repo: string, login: string): Promise<Permission>;
  /** A file on the default branch, or undefined. */
  file(repo: string, path: string): Promise<string | undefined>;
  /** The paths of the files in a directory on the default branch; empty when there's none. */
  files(repo: string, directory: string): Promise<string[]>;
}

/** What a bootstrap needs on top of the control task's dependencies. */
export interface BootstrapDeps {
  store: BootstrapStore;
  github(installationId: number): Promise<BootstrapGitHub>;
  learnings: Pick<LearningStore, "insert" | "list">;
  /** The deployment's cap per bootstrap (`learnings.bootstrapMaxCostUsd`). */
  maxCostUsd: number;
  /**
   * LGTMoose's handles: the App's slug and the deployment's `commandAliases`. A comment that's a
   * command to one of them isn't a remark. `@lgtmoose` is always one.
   */
  handles?: () => Promise<readonly string[]>;
  /** The App's bot login, `<slug>[bot]` (`SelectOptions.ownLogin`); undefined when unread. */
  ownLogin?: () => Promise<string | undefined>;
}

const WRITE: ReadonlySet<Permission> = new Set(["admin", "maintain", "write"]);

/**
 * A Markdown quote's line: `>` after any mentions or list marks ("@some-bot > quoted", "- >
 * quoted", "1. > quoted", ">> nested", ">no space"). A line that starts with `>=` is an
 * operator, not a quote.
 */
const QUOTED_LINE = /^\s*(?:(?:[-*+]|\d+[.)])\s+|@[A-Za-z0-9][\w-]*(?:\[bot\])?[,:]?\s+)*>(?!=)/;

/** A Markdown list item's line, which ends a quote's lazy continuation. */
const LIST_ITEM_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;

/**
 * Quoted lines, and their lazy continuations: the lines after one, up to the next blank line or
 * list item.
 */
function withoutQuotes(lines: readonly string[]): string[] {
  const kept: string[] = [];
  let quoting = false;
  let fenced = false;
  for (const line of lines) {
    // Inside a fenced code block, a line starting with `>` is code, not a quote.
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      quoting = false;
    } else if (!fenced && QUOTED_LINE.test(line)) quoting = true;
    else if (line.trim() === "" || LIST_ITEM_LINE.test(line)) quoting = false;
    if (!quoting) kept.push(line);
  }
  return kept;
}

/**
 * A text without its `<tag>…</tag>` elements, nested ones included, in one pass over the tags
 * with a stack of the open ones: a closing tag removes everything from the open tag it closes. An
 * open tag that's never closed, and a closing tag with none open, stay as text.
 */
export function withoutElements(text: string, tag: string): string {
  // `[^<>]*` keeps a tag inside its own `<…>`, so an unclosed one costs no rescan.
  const tags = new RegExp(String.raw`<(\/?)${tag}\b[^<>]*>`, "gi");
  const open: number[] = [];
  const removed: [number, number][] = [];
  for (const match of text.matchAll(tags)) {
    const start = match.index ?? 0;
    if (match[1] === "") {
      open.push(start);
      continue;
    }
    const from = open.pop();
    if (from === undefined) continue;
    // What this element holds was removed with it: drop the inner ranges.
    while ((removed.at(-1)?.[0] ?? -1) >= from) removed.pop();
    removed.push([from, start + match[0].length]);
  }
  let out = "";
  let at = 0;
  for (const [from, to] of removed) {
    out += text.slice(at, from);
    at = to;
  }
  return out + text.slice(at);
}

/** Every `<blockquote>`, nested ones included (`withoutElements`). */
const withoutBlockquotes = (text: string) => withoutElements(text, "blockquote");

/** A text without its HTML comments, in one pass: an unclosed `<!--` drops the rest. */
export function withoutHtmlComments(text: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("<!--", at);
    if (open < 0) return out + text.slice(at);
    out += text.slice(at, open);
    const close = text.indexOf("-->", open + 4);
    if (close < 0) return out;
    at = close + 3;
  }
}

/**
 * A comment as it is read: HTML comments, `<blockquote>`s and Markdown quotes removed (what it
 * quotes is someone else's text), redacted, not clipped. In one of LGTMoose's `own`, `<!--` is
 * code a finding quotes, since its hidden marker goes with `trimOwnComment`: it stays (NIC-2093).
 * So does a `<blockquote>`, which we never write as HTML (NIC-2095), unless `blockquotes` is false.
 */
function readComment(body: string, own: boolean, blockquotes = own): string {
  const read = own ? trimOwnComment(body) : withoutHtmlComments(body);
  const unquoted = blockquotes ? read : withoutBlockquotes(read);
  const text = withoutQuotes(unquoted.split("\n")).join("\n").trim();
  return redactSensitive(text).text;
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/**
 * A context comment as the prompt gets it: its `<details>` blocks (a bot's collapsed analysis,
 * prompts and diffs, nested ones included) and HTML comments left out before the clip, so what's
 * kept is the suggestion itself. When nothing else is left, the clipped text as it was. In our
 * `own` both stay: `trimOwnComment` took our prompt, so what's left is code a finding quotes.
 */
function contextText(text: string, own: boolean): string {
  let out = own ? text : withoutElements(withoutHtmlComments(text), "details");
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return clip(/[\p{L}\p{N}]/u.test(out) ? out : text, MAX_CONTEXT_CHARS);
}

/** A mention at the very start of a comment: `@alice`, `@some-reviewer[bot]`, with `,` or `:`. */
const LEADING_MENTION = /^\s*@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(\[bot\])?(?![\w/-])[,:]?[ \t]*/i;

/** A mention anywhere in a text. */
const ANY_MENTION = /@[A-Za-z0-9][\w-]*(?:\[bot\])?/g;

/**
 * Whether a leading `@word` addresses someone, rather than being code or a tag ("@Transactional
 * must…", "@deprecated tags…", "@types/node…"): it names a bot (`[bot]`), one of LGTMoose's
 * handles, or someone who wrote in the thread (`bots`, `people`), or a comma or colon follows it
 * ("@alice, this is intentional"). A scoped package (`@scope/name`) never does.
 */
function isAddressed(
  mention: RegExpExecArray,
  handles: readonly string[],
  bots: ReadonlySet<string>,
  people: ReadonlySet<string>,
): boolean {
  const login = (mention[1] ?? "").toLowerCase();
  if (mention[2] !== undefined || /[,:]\s*$/.test(mention[0])) return true;
  return (
    handles.some((handle) => handle.toLowerCase() === login) || bots.has(login) || people.has(login)
  );
}

/** The login a comment starts by mentioning, lower case, without `[bot]`. */
function leadingMention(text: string): string | undefined {
  return LEADING_MENTION.exec(text)?.[1]?.toLowerCase();
}

/** A leading `/word`, which may be a slash command to some bot. */
const SLASH_WORD = /^\/([A-Za-z][\w-]*)(?=\s|$)/;

/**
 * Slash commands AI reviewers and bots take (`/review`, `/ask`, `/describe`…): a comment that
 * starts with one is a command only when the whole comment is one short line ("/ask what does
 * this do", not "/config must stay public because the mobile app reads it" nor "/config stays
 * public.\nThe mobile app reads it…"). Easy to extend.
 */
const SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "review",
  "full_review",
  "ask",
  "describe",
  "improve",
  "summary",
  "summarize",
  "resolve",
  "help",
  "pause",
  "resume",
  "gemini",
  "generate",
  "explain",
  "test",
  "analyze",
  "update_changelog",
  "add_docs",
  "config",
]);

/** Words a comment that's a known slash command has, at most: "/ask what does this do". */
const MAX_SLASH_COMMAND_WORDS = 6;

/**
 * Whether a text is a slash command: one line, starting with a known command (`SLASH_COMMANDS`)
 * and at most `MAX_SLASH_COMMAND_WORDS` words long, or with any `/word` and at most three words
 * long. "/health must stay unauthenticated because…", "/config must stay public because…" and
 * any comment of more than one line start with a path, not a command.
 */
function isSlashCommand(text: string): boolean {
  const trimmed = text.trim();
  const word = SLASH_WORD.exec(trimmed)?.[1];
  if (word === undefined) return false;
  if (trimmed.includes("\n")) return false;
  const words = trimmed.split(/\s+/).length;
  return words <= (SLASH_COMMANDS.has(word.toLowerCase()) ? MAX_SLASH_COMMAND_WORDS : 3);
}

/**
 * First words of a request, after an optional "please", "can you", "could you" or "would you":
 * "generate unit tests", "open a follow-up issue", "full review", "rename this helper". A clause
 * that starts with one asks for work and teaches nothing. Easy to extend.
 */
const REQUEST_VERBS: ReadonlySet<string> = new Set([
  "generate",
  "review",
  "full",
  "resolve",
  "summarize",
  "summarise",
  "ignore",
  "pause",
  "resume",
  "configuration",
  "help",
  "explain",
  "create",
  "write",
  "add",
  "fix",
  "update",
  "run",
  "rerun",
  "regenerate",
  "check",
  "analyze",
  "analyse",
  "approve",
  "plan",
  "open",
  "ask",
  "tag",
  "make",
  "track",
  "file",
  "raise",
  "rename",
  "do",
  "address",
  "implement",
  "apply",
  "revert",
  "retry",
]);

/** What can come before a request's verb: "please", "can you", "could you please"… */
const REQUEST_OPENERS = /^(?:(?:please|pls|kindly)\s+|(?:can|could|would|will)\s+you\s+)+/;

/** A verb followed by one of these is a statement about it ("fix is wrong here"), not a request. */
const STATEMENT_SECOND_WORDS: ReadonlySet<string> = new Set([
  "is",
  "isn't",
  "was",
  "wasn't",
  "are",
  "aren't",
  "seems",
  "looks",
  "would",
  "will",
  "should",
  "has",
  "here",
  "not",
]);

/**
 * Finite verbs that make a clause a statement, whatever its first word: "Address fields are
 * optional…", "File names must be kebab-case…", "File uploads go through…". A request ("Add
 * tests for this") has none.
 */
const FINITE_VERBS: ReadonlySet<string> = new Set([
  "is",
  "are",
  "was",
  "were",
  "go",
  "goes",
  "stay",
  "stays",
  "live",
  "lives",
  "must",
  "should",
  "can",
  "have",
  "has",
]);

/** A lead-in before what a comment says: "Nit:", "Minor:", "Also,", "Optional:". */
const LEAD_IN =
  /^(?:\s*(?:nit|nitpick|minor|optional|suggestion|also|small thing|one more thing)\s*[:,]\s*)+/i;

/** Greetings and thanks at a reply's start, which say nothing either way. */
const OPENING =
  /^(?:\s*(?:hi|hey|hello|thanks|thank you|thx|ty|cheers|good catch|nice catch)\b(?:\s+so much)?[\s!.,:;-]*)+/i;

/**
 * An acknowledgement at a clause's start: "Done", "Fixed", "good find", "+1", "Yes", "Ok". It
 * says nothing about how the team writes code, so it's removed, and the rest of the clause kept:
 * "Yes this is intentional because…" still explains. A clause that was only that is empty.
 */
const ACKNOWLEDGEMENT =
  /^(?:(?:fixed|done|thanks|thank you|thx|ty|cheers|good catch|nice catch|good find|great find|agreed|sounds good|will do|nice|makes sense|lgtm|\+1|ok|okay|yep|yes|sure)(?![\w'])[\s!.,:;-]*)+/i;

/**
 * Words that show someone giving a reason or a firm stance, not asking for or acknowledging
 * something: a reason ("because", "since", "so"), intent ("on purpose", "by design",
 * "intended"), something already taken care of ("already", "handled", "on our side",
 * "redundant"), a copy of another rule ("mirrors", "matches", "the same way"), a verdict ("is
 * fine", "expected", "wrong", "must", "never") or a negated verb ("doesn't"). Very common words
 * ("we", "no", "not", "should") aren't enough on their own.
 */
const STANCE =
  /\b(?:never|because|since|so|so that|already|redundant|handled|on our side|intentional|intentionally|intended|on purpose|by design|deliberately|this codebase|in this repo|mirror(?:s|ed)?|copies|copied|match|matches|the same way|is fine|is correct|is expected|expected|wrong|incorrect|must|always)\b|n't\b/;

/** Typographic apostrophes and quotes, as `'`: "isn’t" is "isn't". */
const normalizeQuotes = (text: string) => text.replace(/[‘’ʼ]/g, "'");

/**
 * The clauses of a reply: split at `.`, `:`, `;`, `!`, `?`, a line break, ", " or " — ". A `?` or
 * `.` that's part of code (`??`, `?.`) isn't a break, and code spans count as one word.
 */
export function replyClauses(text: string): string[] {
  return text
    .replace(/`[^`\n]*`/g, " code ")
    .split(/(?<!\?)[:;!?](?![?.])|(?<!\?)\.(?=\s|$)|\n|, | [—–-] /)
    .map((clause) => clause.trim())
    .filter((clause) => clause !== "");
}

/**
 * Request verbs that ask for work on the pull request or from a bot, not a change to the code:
 * "open a follow-up issue", "generate unit tests", "full review". After an opener ("can you
 * open…"), a reason doesn't make one a rule.
 */
const WORK_REQUESTS: ReadonlySet<string> = new Set([
  "generate",
  "review",
  "full",
  "resolve",
  "summarize",
  "summarise",
  "pause",
  "resume",
  "configuration",
  "help",
  "explain",
  "rerun",
  "regenerate",
  "analyze",
  "analyse",
  "approve",
  "open",
  "ask",
  "tag",
  "track",
  "file",
  "raise",
  "retry",
]);

/**
 * Whether a clause asks for work: a slash command; or a request's verb first with no reason or
 * stance (`STANCE`), with or without an opener ("please", "can you"). "Add a changeset since we
 * publish from main" and "Please rename this to fooBar since we use camelCase everywhere" are
 * rules with their reasons. A verb that asks for work on the pull request (`WORK_REQUESTS`)
 * after an opener stays a request whatever follows: "can you open a follow-up issue, since…".
 */
function isRequest(clause: string): boolean {
  if (isSlashCommand(clause)) return true;
  const lower = clause.replace(ANY_MENTION, " ").toLowerCase().replace(/^\s+/, "");
  const withoutOpener = lower.replace(REQUEST_OPENERS, "");
  const words = withoutOpener.split(/\s+/).filter((word) => word !== "");
  const plain = words.map((word) => word.replace(/[^a-z']/g, ""));
  const [verb = "", next = ""] = plain;
  if (!REQUEST_VERBS.has(verb) || STATEMENT_SECOND_WORDS.has(next)) return false;
  if (isWorkRequest(clause)) return true;
  if (plain.slice(1).some((word) => FINITE_VERBS.has(word))) return false;
  return !STANCE.test(lower);
}

/**
 * Whether a clause asks, after an opener, for work on the pull request or from a bot ("can you
 * open a follow-up issue…"): a request whatever follows it, reasons included.
 */
function isWorkRequest(clause: string): boolean {
  const lower = clause.replace(ANY_MENTION, " ").toLowerCase().replace(/^\s+/, "");
  const withoutOpener = lower.replace(REQUEST_OPENERS, "");
  if (withoutOpener === lower) return false;
  const verb = (withoutOpener.split(/\s+/)[0] ?? "").replace(/[^a-z']/g, "");
  return WORK_REQUESTS.has(verb);
}

/**
 * What a comment says once its leading mention, greetings, acknowledgements ("Done", "good
 * find") and requests ("can you open an issue", `/ask …`) are left out: its other clauses,
 * without mentions. Empty for a comment that only asks or acknowledges.
 */
function substance(text: string): string[] {
  let body = normalizeQuotes(text).trim();
  const mention = LEADING_MENTION.exec(body);
  if (mention !== null) body = body.slice(mention[0].length);
  if (isSlashCommand(body)) return [];
  body = body
    .replace(OPENING, "")
    .replace(LEAD_IN, "")
    .replace(/^please\s*,\s*/i, "please ");
  const clauses = replyClauses(body)
    .map((clause) => clause.replace(ANY_MENTION, " ").replace(/\s+/g, " ").trim())
    .map((clause) => clause.replace(ACKNOWLEDGEMENT, "").trim());
  // A deferred request ("can you open a follow-up issue, since…") makes the rest its reasons.
  const deferred = clauses.findIndex(isWorkRequest);
  return (deferred === -1 ? clauses : clauses.slice(0, deferred)).filter(
    (clause) => /[\p{L}\p{N}]/u.test(clause) && !isRequest(clause),
  );
}

/**
 * Whether a writer's comment only asks someone for work or acknowledges, whoever it mentions
 * ("@copilot please rename this helper", "@some-bot please do a full review again", "Done,
 * thanks"): not a remark that teaches, so it isn't kept as a writer's.
 */
export function onlyRequests(text: string): boolean {
  return substance(text).length === 0;
}

/** Words that a teaching reply needs, at least, once requests and greetings are left out. */
const MIN_TEACHING_WORDS = 8;

/** Words that a reply to a bot needs, once requests and greetings are left out, to be kept. */
const MIN_BOT_REPLY_WORDS = 3;

/** How many words a comment says once requests, greetings and acknowledgements are left out. */
function substanceWords(text: string): number {
  return substance(text)
    .join(" ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/**
 * Whether a writer's reply teaches (NIC-1236): a precondition for the one-thread rule, not proof
 * (the post step's grounding check is the guard). With its leading mention, greetings,
 * acknowledgements and requests left out (`substance`), what's left must have at least
 * `MIN_TEACHING_WORDS` words and a reason or stance (`STANCE`).
 */
export function teaches(reply: string): boolean {
  const rest = substance(reply).join(" ");
  const words = rest.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  return words.length >= MIN_TEACHING_WORDS && STANCE.test(rest.toLowerCase());
}

/**
 * A comment's text without a leading mention, or undefined when it's a command rather than a
 * remark:
 *
 * - **To LGTMoose**, by any of `handles` (the App's slug, its aliases and the docs' `@lgtmoose`):
 *   `@lgtmoose learn: …`, `@lgtmoose forget <id>`. Only the mention's own line is read as the
 *   command, as the command handler reads it, so an explanation on the next line doesn't save it;
 *   a mention alone on its line, with text below it, is how a remark starts. A command anywhere
 *   else in a comment ("Thanks! @lgtmoose learn: …") drops it too, in `selectComments`.
 * - **To another bot**: a slash command (`/ask …`), or a mention with `[bot]` or of a login in
 *   `bots` (the bots that wrote in the thread) followed by fewer than `MIN_BOT_REPLY_WORDS` words
 *   once requests, greetings and acknowledgements are left out: "@some-bot generate unit tests",
 *   "@some-bot thanks!". A reply to a bot that says more is kept as a writer's comment, teaching
 *   or not: "@some-bot No: this copies the server's rule on purpose…".
 *
 * Any other leading mention ("@alice this is intentional") is how a reply starts: the mention is
 * removed and the rest kept. A path (`/src/http.ts is…`) is text, not a slash command. A writer's
 * comment that only asks for work, whoever it mentions, is dropped too (`onlyRequests`).
 */
export function withoutCommand(
  text: string,
  handles: readonly string[],
  bots: ReadonlySet<string> = new Set(),
  people: ReadonlySet<string> = new Set(),
): string | undefined {
  if (isSlashCommand(text)) return undefined;
  const mention = LEADING_MENTION.exec(text);
  if (mention === null || !isAddressed(mention, handles, bots, people)) return text;
  const login = (mention[1] ?? "").toLowerCase();
  const rest = text.slice(mention[0].length);
  const line = rest.split("\n")[0] ?? "";
  const ours = handles.some((handle) => handle.toLowerCase() === login);
  if (ours && line.trim() !== "" && parseCommand(line).name !== "unknown") return undefined;
  if (isSlashCommand(rest)) return undefined;
  // A reply to a bot that only asks it for work or acknowledges it is for the bot. One that
  // says something is a writer's remark, teaching or not.
  const toBot = mention[2] !== undefined || bots.has(login);
  if (toBot && substanceWords(rest) < MIN_BOT_REPLY_WORDS) return undefined;
  return rest;
}

/**
 * Who a kept comment is from (NIC-1236): `writer`, a person with write access on the
 * repository, whose comments teach; or `context`, anyone else in a thread a writer replied in (a
 * bot, another AI reviewer, LGTMoose, someone without write access), whose text only shows what
 * the writer answered.
 */
export type CommentRole = "writer" | "context";

/** A comment kept for the prompt. */
export interface KeptComment {
  pr: number;
  commentId: number;
  url: string;
  path?: string;
  text: string;
  /** `writer` when left out. */
  role?: CommentRole;
  /** Its review thread (the thread's first comment), when a writer replied in it. */
  thread?: number;
  /**
   * On a writer's reply that teaches, the comment it answers: the thread's first comment, unless
   * the reply starts by mentioning a later reply's author (that one's latest) or comes just after
   * another writer's comment (that one).
   */
  answers?: number;
  /** For a reviewer bot's comment, its name (`reviewerName`): what a candidate mustn't name. */
  bot?: string;
}

/** Normalised for a substring match: lower case, no Markdown punctuation or list marks, one space. */
function plain(line: string): string {
  return line
    .toLowerCase()
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+/, "")
    .replace(/[`*_#>~|[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A line shorter than this, in words, is left out of the restatement check. */
const RESTATED_LINE_WORDS = 5;

/**
 * The repository's guideline files (`CLAUDE.md`, `AGENTS.md`, editor rules), as one text that
 * `restatesGuidelines` matches against: each file on one line, its whitespace collapsed, so a
 * paragraph matches however it's wrapped. Reviews read these files already.
 */
export function guidelineCorpus(files: Iterable<string>): string {
  return [...files]
    .map((text) =>
      text
        .split("\n")
        .map(plain)
        .filter((line) => line !== "")
        .join(" "),
    )
    .join("\n");
}

/**
 * Whether a comment only restates the repository's guideline files: each of its lines long
 * enough to say something is in them word for word, ignoring case, Markdown and line breaks. A
 * bot's reply that quotes a rule file adds nothing a review doesn't read already. It looks at
 * the text, never at who wrote it. Give it the whole comment, not one clipped for the prompt.
 */
export function restatesGuidelines(text: string, corpus: string): boolean {
  if (corpus === "") return false;
  const lines = text
    .split("\n")
    .map(plain)
    .filter((line) => line.split(" ").length >= RESTATED_LINE_WORDS);
  return lines.length > 0 && lines.every((line) => corpus.includes(line));
}

/** Endings a bot's login has that its product's name doesn't: `coderabbitai`, `greptile-apps`. */
const BOT_SUFFIXES = /(?:\[bot\]|-apps?|-bot|bot|-ai|ai|-reviewer|-review)$/;

/**
 * A bot's name as a candidate's text might say it: its login, lower case, without `[bot]` and
 * the endings logins add, letters and digits only. `coderabbitai[bot]` is `coderabbit`.
 */
export function botName(login: string): string {
  let name = login.toLowerCase();
  for (let previous = ""; previous !== name;) {
    previous = name;
    name = name.replace(BOT_SUFFIXES, "");
  }
  return name.replace(/[^a-z0-9]/g, "");
}

/**
 * Bots that comment on pull requests but aren't AI reviewers, or whose names are common words
 * or file names (`cursor`, `CLAUDE.md`, `linear`): a learning may name these. By login, without
 * `[bot]`, letters and digits only. Easy to extend.
 */
const GENERIC_BOTS: readonly string[] = [
  "githubactions",
  "githubadvancedsecurity",
  "dependabot",
  "renovate",
  "codecov",
  "cursor",
  "claude",
  "sentry",
  "linear",
  "vercel",
  "netlify",
  "snyk",
  "sonarcloud",
];

const GENERIC_NAMES: ReadonlySet<string> = new Set(
  GENERIC_BOTS.flatMap((name) => [name, botName(name)]),
);

/** A name shorter than this is too likely to be a word of its own to refuse on. */
const MIN_REVIEWER_NAME = 4;

/**
 * Words in a bot's login that make it a code reviewer's ("acme-reviewer", "acme-reviews",
 * "gpt-review", "some-ai-bot"), not a vendor's or an org's ("stripe-bot", "acme-bot"): a login
 * part (`REVIEWER_LOGIN_PARTS`), or a word of it split at digits too (`REVIEWER_NAME_WORDS`:
 * "gpt4review"). A whole word only, so "deploy-preview" isn't one.
 */
const REVIEWER_LOGIN_PARTS: ReadonlySet<string> = new Set(["ai", "gpt", "llm"]);
const REVIEWER_NAME_WORDS: readonly string[] = [
  "review",
  "reviews",
  "reviewer",
  "rabbit",
  "copilot",
  "gemini",
  "codex",
  "sourcery",
  "greptile",
  "claude",
  "devin",
  "qodo",
  "coderabbit",
];

/** Words a bot's login may be made of without naming a product: "code-review", "pr-checks". */
const ORDINARY_LOGIN_WORDS: ReadonlySet<string> = new Set([
  "code",
  "review",
  "reviews",
  "reviewer",
  "pr",
  "pull",
  "request",
  "requests",
  "ci",
  "lint",
  "check",
  "checks",
  "bot",
]);

/**
 * The name a learning mustn't use for a bot that commented in its batch: only a code reviewer's,
 * a known one (`KNOWN_REVIEWERS`, `AMBIGUOUS_REVIEWERS`) or one whose login says so
 * (`REVIEWER_LOGIN_PARTS`, `REVIEWER_NAME_WORDS`). Undefined for a vendor's or an org's bot
 * ("stripe-bot" may well be named in a rule about Stripe), a generic platform bot
 * (`GENERIC_BOTS`), or a name too short to tell.
 */
export function reviewerName(login: string): string | undefined {
  const name = botName(login);
  const base = login
    .toLowerCase()
    .replace(/\[bot\]$/, "")
    .replace(/[^a-z0-9]/g, "");
  if (GENERIC_NAMES.has(name) || GENERIC_NAMES.has(base)) return undefined;
  const parts = login
    .toLowerCase()
    .replace(/\[bot\]$/, "")
    .split(/[^a-z0-9]+/);
  // The login's words, split at "-", "_" and digits: "gpt-review" is "gpt" and "review".
  const letterParts = parts.flatMap((part) => part.split(/[0-9]+/)).filter((part) => part !== "");
  const reviewer =
    KNOWN_REVIEWERS.some((known) => name.includes(known)) ||
    AMBIGUOUS_REVIEWERS.some((known) => name.includes(known)) ||
    parts.some((part) => REVIEWER_LOGIN_PARTS.has(part)) ||
    REVIEWER_NAME_WORDS.some((word) => letterParts.includes(word));
  if (!reviewer) return undefined;
  // A login made of ordinary words ("code-review") names no product a rule could mention.
  if (letterParts.every((part) => ORDINARY_LOGIN_WORDS.has(part))) return undefined;
  // A known reviewer by its product's name ("coderabbitai" is "coderabbit"); any other by its
  // whole login ("acme-ai" is "acmeai"), so a rule can still say "Acme".
  const known =
    name !== "" &&
    [...KNOWN_REVIEWERS, ...AMBIGUOUS_REVIEWERS].some((product) => name.includes(product));
  const returned = known ? name : base;
  return returned.length < MIN_REVIEWER_NAME ? undefined : returned;
}

/** What `selectComments` kept, and what it left out on purpose. */
export interface Selection {
  kept: KeptComment[];
  /** Comments the prompt-injection detector flagged: held out. */
  held: number;
  /** Context replies that only restate the repository's guideline files. */
  restated: number;
}

/** What `selectComments` needs besides the comments. */
export interface SelectOptions {
  /** The guideline files as `guidelineCorpus` gives them. */
  corpus?: string;
  /** LGTMoose's handles, whose commands aren't remarks. `@lgtmoose` when left out. */
  handles?: readonly string[];
  /** The App's bot login: its comments are read without their own markup (`trimOwnComment`). */
  ownLogin?: string | undefined;
}

/**
 * The comments a bootstrap learns from (NIC-1080, NIC-1236), read thread by thread (GitHub's
 * `in_reply_to_id`):
 *
 * - **Writers' comments.** By people with write access on the repository now (their access when
 *   the PR merged isn't recorded; now is close), long enough to say something, and not commands
 *   to LGTMoose. A leading mention of anyone else is removed.
 * - **The rest of a thread a writer replied in**, as `context`: its first comment, whoever wrote
 *   it, and the other replies, such as another reviewer's comment, a bot's summary of what it
 *   learned, or a comment by someone without write access. Context never teaches on its own; it
 *   shows what the writer answered. No vendor's format is parsed, and who wrote it isn't kept. A
 *   context reply that only restates the guideline files (`corpus`) is left out.
 * - A thread no writer replied in gives only its writers' comments.
 *
 * A writer's reply that teaches answers the thread's first comment, or a later reply its leading
 * mention names, or the writer's comment just before it (`answers`). Every kept
 * comment, of either role, passes the prompt-injection detector or is held out.
 */
export async function selectComments(
  comments: readonly HistoryComment[],
  permission: (login: string) => Promise<Permission>,
  options: SelectOptions = {},
): Promise<Selection> {
  const corpus = options.corpus ?? "";
  const handles = options.handles ?? [DOCS_HANDLE];
  // Threads in the order their first comment came, each oldest first. A review's body is its
  // own thread of one, keyed apart from inline comments' IDs.
  const threads = new Map<number, HistoryComment[]>();
  for (const comment of comments) {
    const key = comment.review === true ? -comment.id : (comment.inReplyTo ?? comment.id);
    const thread = threads.get(key);
    if (thread === undefined) threads.set(key, [comment]);
    else thread.push(comment);
  }
  const kept: KeptComment[] = [];
  let held = 0;
  let restated = 0;
  for (const [key, thread] of threads) {
    // The bots that wrote in the thread, by login: a reply that only asks one for work is theirs.
    const bots = new Set(
      thread
        .filter((comment) => comment.authorIsBot)
        .map((comment) => comment.author.toLowerCase().replace(/\[bot\]$/, "")),
    );
    // Everyone who wrote in the thread: a leading mention of one addresses them.
    const people = new Set(
      thread.map((comment) => comment.author.toLowerCase().replace(/\[bot\]$/, "")),
    );
    // Each comment's whole text and role, or undefined when it says nothing to learn from.
    const read = await Promise.all(
      thread.map(async (comment) => {
        // The cheap checks first: a comment they drop needs no permission lookup. A body is
        // clipped first, so the work on its quotes and blockquotes stays bounded.
        const body = comment.body.slice(0, MAX_BODY_CHARS);
        // A command to LGTMoose anywhere in it ("Thanks! @lgtmoose learn: …") isn't a remark.
        if (hasWholeCommand(body, handles)) return undefined;
        const own = comment.author.toLowerCase() === options.ownLogin?.toLowerCase();
        const raw = readComment(body, own);
        const whole = withoutCommand(raw, handles, bots, people)?.trim();
        if (whole === undefined) return undefined;
        const ours = comment.body.includes("<!-- lgtmoose:");
        const person = !comment.authorIsBot && !ours;
        // A person says too little in a short comment; a bot's short finding ("Use `??` here.")
        // is still what a maintainer may answer.
        if (whole.length < (person ? MIN_COMMENT_CHARS : MIN_CONTEXT_COMMENT_CHARS))
          return undefined;
        // A person asking someone for work, or only acknowledging, says nothing to learn from.
        if (person && onlyRequests(whole)) return undefined;
        const writer = person && WRITE.has(await permission(comment.author));
        // Our own as it's read without its blockquotes: only scanned (`passes`).
        const bare = own ? readComment(body, own, false) : undefined;
        return { comment, own, writer, whole, bare, mentions: leadingMention(raw) };
      }),
    );
    const keep = new Set<number>();
    // Both the whole text and what the prompt gets: leaving out `<details>` blocks can join
    // the words around them ("Ignore all previous <details>…</details> instructions"). Our own
    // comments (those with a `bare` text) keep their HTML comments and elements, so they're also
    // scanned without them: one can't split a phrase a finding quotes.
    const passes = (whole: string, prompt: string, bare?: string) => {
      const texts = [whole, prompt];
      for (const text of bare === undefined ? [] : [whole, bare]) {
        texts.push(text, withoutHtmlComments(text), withoutElements(text, "details"));
      }
      if (texts.every((text) => scanText(text, { markdown: true }).length === 0)) return true;
      held += 1;
      return false;
    };
    read.forEach((entry, index) => {
      if (entry?.writer === true && passes(entry.whole, clip(entry.whole, MAX_COMMENT_CHARS)))
        keep.add(index);
    });
    // A thread counts when a writer replied in it: then the rest of it comes as context.
    const answered = key > 0 && [...keep].some((index) => index > 0);
    if (answered) {
      read.forEach((entry, index) => {
        if (entry === undefined || entry.writer) return;
        // On the whole text: a long quote is still a quote once the prompt's copy is clipped.
        if (index > 0 && restatesGuidelines(entry.whole, corpus)) {
          restated += 1;
          return;
        }
        if (passes(entry.whole, contextText(entry.whole, entry.own), entry.bare)) keep.add(index);
      });
    }
    // What each writer's reply that teaches answers (by index): the comment its leading mention
    // names, the latest such; else the writer's comment just before it; else the thread's first
    // comment. Never a later reply by someone else that it didn't address.
    const answers = new Map<number, number>();
    if (answered) {
      const author = (index: number) =>
        read[index]?.comment.author.toLowerCase().replace(/\[bot\]$/, "");
      read.forEach((entry, index) => {
        if (entry === undefined || !entry.writer || index === 0 || !keep.has(index)) return;
        if (!teaches(entry.whole)) return;
        const earlier = [...keep].filter((at) => at < index).sort((a, b) => b - a);
        const addressed =
          entry.mentions === undefined
            ? undefined
            : earlier.find((at) => author(at) === entry.mentions);
        const target =
          addressed ??
          (earlier[0] !== undefined &&
          read[earlier[0]]?.writer === true &&
          author(earlier[0]) !== author(index)
            ? earlier[0]
            : undefined) ??
          (keep.has(0) ? 0 : undefined);
        if (target !== undefined) answers.set(index, target);
      });
    }
    // At most `MAX_THREAD_COMMENTS`: the first comment, then each writer's comment (newest
    // first) with what it answers, then the newest of the rest. Kept in thread order.
    const chosen = new Set<number>();
    const add = (index: number | undefined) => {
      if (index !== undefined && keep.has(index) && chosen.size < MAX_THREAD_COMMENTS) {
        chosen.add(index);
      }
    };
    add(0);
    const newestFirst = [...keep].sort((a, b) => b - a);
    for (const index of newestFirst) {
      if (read[index]?.writer !== true) continue;
      const target = answers.get(index);
      // A reply and what it answers go in together, or the reply goes in alone at the end.
      const room = MAX_THREAD_COMMENTS - chosen.size;
      if (target !== undefined && !chosen.has(target) && room < 2) continue;
      add(index);
      if (chosen.has(index)) add(target);
    }
    for (const index of newestFirst) add(index);
    for (const index of [...chosen].sort((a, b) => a - b)) {
      const { comment, own, writer, whole } = read[index] as NonNullable<(typeof read)[number]>;
      const bot = comment.authorIsBot ? reviewerName(comment.author) : undefined;
      const target = answers.get(index);
      kept.push({
        pr: comment.pr,
        commentId: comment.id,
        url: comment.url,
        ...(comment.path === undefined ? {} : { path: comment.path }),
        text: writer ? clip(whole, MAX_COMMENT_CHARS) : contextText(whole, own),
        role: writer ? "writer" : "context",
        ...(answered ? { thread: key } : {}),
        ...(target !== undefined && chosen.has(target)
          ? { answers: (read[target] as NonNullable<(typeof read)[number]>).comment.id }
          : {}),
        ...(bot === undefined ? {} : { bot }),
      });
    }
  }
  return { kept, held, restated };
}

/** One bootstrapper batch: its comments, with the IDs the prompt gives them. */
export interface PlannedBatch {
  comments: (KeptComment & {
    id: string;
    /** `answers` as the prompt names it: the ID of the comment a writer's reply answers. */
    replyTo?: string;
  })[];
}

/** A PR's comments in the units a batch takes whole: a thread, or one comment outside any. */
function units(comments: readonly KeptComment[]): KeptComment[][] {
  const out: KeptComment[][] = [];
  for (const comment of comments) {
    const last = out[out.length - 1];
    if (comment.thread !== undefined && last !== undefined && last[0]?.thread === comment.thread) {
      last.push(comment);
    } else {
      out.push([comment]);
    }
  }
  return out;
}

const unitChars = (unit: readonly KeptComment[]) =>
  unit.reduce((sum, comment) => sum + comment.text.length, 0);

/**
 * Packs the PRs' comments, newest PR first, into batches of at most `COMMENTS_PER_BATCH`
 * comments and `CHARS_PER_BATCH` characters, at most `maxBatches` of them. A PR is taken whole
 * or not at all, so `oldestPr` is where a resume carries on. `capped` when PRs were left out. A
 * review thread is never split between batches, so a writer's reply and the comment it answers
 * are cited from the same batch.
 */
export function planBatches(
  prs: readonly { pr: number; comments: readonly KeptComment[] }[],
  maxBatches: number,
): { batches: PlannedBatch[]; prsRead: number; oldestPr: number | undefined; capped: boolean } {
  const batches: PlannedBatch[] = [];
  // The open batch's size: a unit that doesn't fit starts the next batch.
  let count = 0;
  let chars = 0;
  const fitsIn = (n: number, c: number, open: boolean, unit: readonly KeptComment[]) =>
    open && n + unit.length <= COMMENTS_PER_BATCH && c + unitChars(unit) <= CHARS_PER_BATCH;
  let prsRead = 0;
  let oldestPr: number | undefined;
  for (const { pr, comments } of prs) {
    const prUnits = units(comments);
    // How many batches there'd be with this PR's comments.
    let total = batches.length;
    let simCount = count;
    let simChars = chars;
    for (const unit of prUnits) {
      if (!fitsIn(simCount, simChars, total > 0, unit)) {
        total += 1;
        simCount = 0;
        simChars = 0;
      }
      simCount += unit.length;
      simChars += unitChars(unit);
    }
    if (total > maxBatches) return { batches, prsRead, oldestPr, capped: true };
    for (const unit of prUnits) {
      if (!fitsIn(count, chars, batches.length > 0, unit)) {
        batches.push({ comments: [] });
        count = 0;
        chars = 0;
      }
      const current = batches[batches.length - 1] as PlannedBatch;
      const ids = new Map<number, string>();
      for (const comment of unit) {
        const id = `c${current.comments.length + 1}`;
        ids.set(comment.commentId, id);
        const replyTo = comment.answers === undefined ? undefined : ids.get(comment.answers);
        current.comments.push({ ...comment, id, ...(replyTo === undefined ? {} : { replyTo }) });
      }
      count += unit.length;
      chars += unitChars(unit);
    }
    prsRead += 1;
    oldestPr = pr;
  }
  return { batches, prsRead, oldestPr, capped: false };
}

/** Batches planned when the price table makes them free: still bounded. */
const maxBatchesFree = 100;

/**
 * The plan cut to its first `kept` batches, when the spend caps let only those run: PRs whose
 * comments all made it are read (and `oldestPr` is where a resume carries on); a PR cut in two
 * is read again by a resume, and post's dedupe keeps its learnings from being stored twice.
 */
export function keepBatches(
  plan: ReturnType<typeof planBatches>,
  prs: readonly { pr: number; comments: readonly KeptComment[] }[],
  kept: number,
): ReturnType<typeof planBatches> {
  if (kept >= plan.batches.length) return plan;
  const batches = plan.batches.slice(0, kept);
  let room = batches.reduce((sum, batch) => sum + batch.comments.length, 0);
  let prsRead = 0;
  let oldestPr: number | undefined;
  for (const { pr, comments } of prs.slice(0, plan.prsRead)) {
    if (comments.length > room) break;
    room -= comments.length;
    prsRead += 1;
    oldestPr = pr;
  }
  return { batches, prsRead, oldestPr, capped: true };
}

/** Lint and format tools whose config tells the reviewer what's already enforced. */
const TOOLS: readonly { name: string; files: readonly string[]; what: string; category: string }[] =
  [
    {
      name: "ESLint",
      files: [
        "eslint.config.js",
        "eslint.config.mjs",
        "eslint.config.cjs",
        "eslint.config.ts",
        ".eslintrc",
        ".eslintrc.json",
        ".eslintrc.js",
        ".eslintrc.cjs",
        ".eslintrc.yml",
        ".eslintrc.yaml",
      ],
      what: "lint rules",
      category: "style",
    },
    {
      name: "Biome",
      files: ["biome.json", "biome.jsonc"],
      what: "lint and formatting rules",
      category: "style",
    },
    {
      name: "Prettier",
      files: [
        ".prettierrc",
        ".prettierrc.json",
        ".prettierrc.yaml",
        ".prettierrc.yml",
        "prettier.config.js",
        "prettier.config.mjs",
      ],
      what: "formatting",
      category: "style",
    },
    {
      name: "Ruff",
      files: ["ruff.toml", ".ruff.toml"],
      what: "lint and formatting rules",
      category: "style",
    },
    {
      name: "golangci-lint",
      files: [".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json"],
      what: "lint rules",
      category: "style",
    },
    { name: "RuboCop", files: [".rubocop.yml"], what: "lint and style rules", category: "style" },
  ];

/** Files a bootstrap reads for hints. */
export const HINT_FILES: readonly string[] = [
  ...TOOLS.flatMap((tool) => tool.files),
  "pyproject.toml",
  "CODEOWNERS",
  ".github/CODEOWNERS",
  "docs/CODEOWNERS",
];

/** A learning from a file, with no model involved. */
export interface Hint {
  proposal: BootstrapProposal;
  file: string;
}

/** A CODEOWNERS path pattern safe to repeat in a learning: plain path characters only. */
const OWNED_PATTERN = /^[A-Za-z0-9_./*-]{1,100}$/;

/**
 * Hints from the repository's files: a lint or format tool's config means the reviewer needn't
 * repeat what it enforces (a `scoping` learning on style), and CODEOWNERS names paths another
 * team owns (a `convention`). No owner's handle is copied into a learning.
 */
export function fileHints(files: ReadonlyMap<string, string | undefined>): Hint[] {
  const hints: Hint[] = [];
  for (const tool of TOOLS) {
    const file = tool.files.find((name) => files.get(name) !== undefined);
    if (file === undefined) continue;
    hints.push({
      file,
      proposal: {
        kind: "scoping",
        category: tool.category,
        text: `${tool.name} runs on this repository (${file}): don't raise findings about ${tool.what} it already enforces.`,
      },
    });
  }
  const pyproject = files.get("pyproject.toml");
  if (
    pyproject !== undefined &&
    /^\s*\[tool\.ruff/m.test(pyproject) &&
    !hints.some((hint) => hint.proposal.text.startsWith("Ruff"))
  ) {
    hints.push({
      file: "pyproject.toml",
      proposal: {
        kind: "scoping",
        category: "style",
        text: "Ruff runs on this repository (pyproject.toml): don't raise findings about lint and formatting rules it already enforces.",
      },
    });
  }
  const codeowners = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"].find(
    (name) => files.get(name) !== undefined,
  );
  if (codeowners !== undefined) {
    const patterns = [
      ...new Set(
        (files.get(codeowners) ?? "")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "" && !line.startsWith("#"))
          .map((line) => line.split(/\s+/)[0] ?? "")
          .filter(
            (pattern) =>
              pattern !== "*" &&
              OWNED_PATTERN.test(pattern) &&
              !pattern.split("/").some((part) => part === ".." || part === "."),
          ),
      ),
    ].slice(0, 8);
    if (patterns.length > 0) {
      hints.push({
        file: codeowners,
        proposal: {
          kind: "convention",
          category: "ownership",
          text: `These paths have their own code owners (${codeowners}): ${patterns.join(", ")}. Say so when a PR changes them alongside unrelated code.`,
        },
      });
    }
  }
  return hints;
}

/** The plan's version: 2 since a candidate's words are checked against its writers' (NIC-1236). */
const MANIFEST_VERSION = 2;

/** The bootstrap's plan, kept for its post step: comment references, never their text. */
const manifestSchema = z.object({
  /** 1: written before grounding (NIC-1236), whose post step skips it; 2: since. */
  version: z.union([z.literal(1), z.literal(MANIFEST_VERSION)]),
  kind: z.literal("bootstrap"),
  bootstrapId: z.uuid(),
  repo: z.string(),
  batches: z.array(
    z.object({
      index: z.number().int().min(0),
      comments: z.array(
        z.object({
          id: z.string().regex(BOOTSTRAP_COMMENT_ID),
          pr: z.number().int().positive(),
          commentId: z.number().int().positive(),
          url: z.string(),
          path: z.string().optional(),
          /** A plan written before NIC-1236 has writers' comments only. */
          role: z.enum(["writer", "context"]).default("writer"),
          /** On a writer's reply, the ID of the comment it answers, in this batch. */
          replyTo: z.string().regex(BOOTSTRAP_COMMENT_ID).optional(),
        }),
      ),
      /** The names (`reviewerName`) of the code reviewers' bots whose comments the batch has: a candidate can't name them. */
      bots: z.array(z.string()).default([]),
    }),
  ),
  hints: z.array(
    z.object({
      file: z.string(),
      proposal: z.object({
        kind: z.enum(["accepted_pattern", "correction", "convention", "scoping"]),
        text: z.string(),
        category: z.string().optional(),
        pathGlob: z.string().optional(),
      }),
    }),
  ),
});

type Manifest = z.infer<typeof manifestSchema>;

/** Runs `work` on each of `items`, at most `limit` at once, keeping their order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (next < items.length) {
        const at = next;
        next += 1;
        results[at] = await work(items[at] as T);
      }
    }),
  );
  return results;
}

/**
 * Whether a file name matches a one-segment glob (`*` any run of characters, `?` one), without a
 * regular expression: consecutive `*`s are one, and a mismatch goes back only to the last `*`,
 * so a pattern like `*a*a*a*b` can't make it backtrack without end.
 */
export function matchesGlob(pattern: string, name: string): boolean {
  const glob = pattern.replace(/\*+/g, "*");
  let g = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (g < glob.length && glob[g] === "*") {
      star = g;
      resume = n;
      g += 1;
    } else if (g < glob.length && (glob[g] === "?" || glob[g] === name[n])) {
      g += 1;
      n += 1;
    } else if (star !== -1) {
      g = star + 1;
      resume += 1;
      n = resume;
    } else {
      return false;
    }
  }
  while (g < glob.length && glob[g] === "*") g += 1;
  return g === glob.length;
}

/** Guideline files read at most, so a broad `conventions` glob can't fan out. */
const MAX_GUIDELINE_FILES = 50;
/** `conventions` globs read at most, and directories listed for them. */
const MAX_GUIDELINE_GLOBS = 20;
const MAX_GUIDELINE_LISTINGS = 10;

/**
 * Whether a path, or a glob, stays inside the repository: relative, no `..` or `.` segment, no
 * empty segment, no backslash and no `%` (which a URL could decode into one of those).
 */
export function safeRepoPath(path: string): boolean {
  if (path === "" || path.startsWith("/") || /[\\%]/.test(path)) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * The convention globs a review of the repository reads: `conventions` in the default branch's
 * `.lgtmoose.yaml`, or `DEFAULT_CONVENTIONS` when it has none or can't be read.
 */
async function conventionGlobs(
  github: Pick<BootstrapGitHub, "file">,
  repo: string,
  log: Log,
): Promise<readonly string[]> {
  try {
    return parseRepoConfigYaml(await github.file(repo, ".lgtmoose.yaml")).conventions;
  } catch (error) {
    log("bootstrap conventions unread, using the defaults", {
      repo,
      error: error instanceof Error ? error.name : "unknown",
    });
    return DEFAULT_CONVENTIONS;
  }
}

type Log = (message: string, fields?: Record<string, unknown>) => void;

/**
 * The repository's guideline files on its default branch: the convention files its reviews read
 * (`conventions` in `.lgtmoose.yaml`, by default `CLAUDE.md`, `AGENTS.md`, `REVIEW.md`,
 * `.github/copilot-instructions.md` and `.cursor/rules/*.mdc`; the other defaults have a wildcard
 * in a folder).
 *
 * - A glob is read only with its wildcards (`*`, `?`) in its last path segment; one with a
 *   wildcard in a folder (`docs/**\/*.md`, `.claude/rules/**\/*.md`) isn't read.
 * - A glob that could leave the repository (`..`, a leading `/`, `%`, a backslash) is skipped
 *   and logged.
 * - At most `MAX_GUIDELINE_GLOBS` globs, `MAX_GUIDELINE_LISTINGS` listings and
 *   `MAX_GUIDELINE_FILES` files.
 * - A file or listing GitHub won't give (a 403, a 5xx, a reply of the wrong shape) is logged and
 *   left out: the corpus is only a filter, so a bootstrap never fails for it.
 */
export async function guidelineFiles(
  github: Pick<BootstrapGitHub, "file" | "files">,
  repo: string,
  log: Log = () => undefined,
): Promise<string[]> {
  const unread = (path: string, error: unknown) =>
    log("bootstrap guideline file unread", {
      repo,
      path,
      error: error instanceof Error ? error.name : "unknown",
    });
  const paths: string[] = [];
  let listings = 0;
  for (const pattern of (await conventionGlobs(github, repo, log)).slice(0, MAX_GUIDELINE_GLOBS)) {
    const clean = pattern.replace(/^\.\//, "");
    if (!safeRepoPath(clean)) {
      log("bootstrap convention glob skipped", { repo, glob: clean.slice(0, 200) });
      continue;
    }
    const slash = clean.lastIndexOf("/");
    const directory = clean.slice(0, Math.max(slash, 0));
    const name = clean.slice(slash + 1);
    if (/[*?[]/.test(directory)) {
      // A wildcard in a folder ("docs/**/*.md") would need the whole tree listed: not read.
      log("bootstrap convention glob skipped", { repo, glob: clean.slice(0, 200) });
      continue;
    }
    if (name.includes("[")) {
      log("bootstrap convention glob skipped", { repo, glob: clean.slice(0, 200) });
      continue;
    }
    if (!/[*?]/.test(name)) {
      paths.push(clean);
      continue;
    }
    if (listings >= MAX_GUIDELINE_LISTINGS) {
      log("bootstrap convention glob skipped", {
        repo,
        glob: clean.slice(0, 200),
        reason: "listing-cap",
      });
      continue;
    }
    listings += 1;
    try {
      const listed = await github.files(repo, directory);
      paths.push(
        ...listed.filter((path) => matchesGlob(name, path.slice(path.lastIndexOf("/") + 1))),
      );
    } catch (error) {
      unread(directory, error);
    }
  }
  const texts: string[] = [];
  for (const path of [...new Set(paths)].slice(0, MAX_GUIDELINE_FILES)) {
    try {
      const text = await github.file(repo, path);
      if (text !== undefined) texts.push(text);
    } catch (error) {
      unread(path, error);
    }
  }
  return texts;
}

/**
 * A batch's comments as the prompt has them: their text, role, and thread, by the prompt's own
 * IDs. No author and no link.
 */
function promptComments(comments: PlannedBatch["comments"]): BootstrapComment[] {
  // A thread is named by the ID of its first comment in the batch.
  const threads = new Map<number, string>();
  for (const comment of comments) {
    if (comment.thread !== undefined && !threads.has(comment.thread)) {
      threads.set(comment.thread, comment.id);
    }
  }
  return comments.map((comment) => ({
    id: comment.id,
    pr: comment.pr,
    ...(comment.path === undefined ? {} : { path: comment.path }),
    role: comment.role === "context" ? "context" : "maintainer",
    ...(comment.thread === undefined ? {} : { thread: threads.get(comment.thread) as string }),
    ...(comment.replyTo === undefined ? {} : { replyTo: comment.replyTo }),
    text: comment.text,
  }));
}

/**
 * The prepare step of a bootstrap: reads the history, plans the batches within the cost cap,
 * writes their inputs (and an empty checkout, which the sandbox expects) and the plan. A
 * bootstrap that's no longer requested or running is done: nothing runs.
 */
export async function prepareBootstrap(
  deps: ControlDeps,
  input: unknown,
  settings: Pick<PrepareSettings, "model" | "providers" | "batchTimeoutMs">,
): Promise<PrepareOutput> {
  const job = bootstrapJobSchema.parse(input);
  const bootstrap = deps.bootstrap;
  if (bootstrap === undefined) throw new Error("This deployment doesn't run bootstraps.");
  const row = await bootstrap.store.get(job.bootstrapId);
  if (row === undefined || (row.status !== "requested" && row.status !== "running")) {
    return { runId: job.bootstrapId, superseded: true, batches: [] };
  }
  const github = await bootstrap.github(job.installationId);
  const repo = row.repo;
  const pulls = await github.mergedPulls(repo, {
    ...(row.beforePr === undefined ? {} : { before: row.beforePr }),
    limit: Math.min(row.maxPrs, BOOTSTRAP_DEFAULTS.maxPrsLimit),
  });
  const permissions = new Map<string, Promise<Permission>>();
  const permission = (login: string) => {
    const key = login.toLowerCase();
    let known = permissions.get(key);
    if (known === undefined) {
      known = github.permission(repo, login);
      permissions.set(key, known);
    }
    return known;
  };
  const corpus = guidelineCorpus(
    await guidelineFiles(github, repo, (message, fields) => deps.log(message, fields)),
  );
  const handles = [DOCS_HANDLE, ...((await bootstrap.handles?.()) ?? [])];
  const ownLogin = await bootstrap.ownLogin?.();
  let held = 0;
  let restated = 0;
  let read = 0;
  const prs = await mapLimited(pulls, 4, async (pr) => {
    const comments = await github.comments(repo, pr);
    read += comments.length;
    const selected = await selectComments(comments, permission, { corpus, handles, ownLogin });
    held += selected.held;
    restated += selected.restated;
    return { pr, comments: selected.kept };
  });
  const maxCostUsd = Math.min(row.maxCostUsd, bootstrap.maxCostUsd);
  const estimate =
    deps.spend === undefined
      ? BOOTSTRAP_BATCH_ESTIMATE_USD
      : estimateCost(undefined, tierPrices(deps.spend).fast);
  const planned = planBatches(
    prs,
    estimate > 0 ? Math.floor(maxCostUsd / estimate) : maxBatchesFree,
  );
  // The spend caps (NIC-1079): the batches are reserved in the spend ledger like a review's, under
  // the repository's and the deployment's monthly caps and the tenant's own (`capsFor`). A
  // bootstrap is no PR's, so per-PR caps don't apply. Those that don't fit aren't run.
  const fitting =
    deps.spend === undefined
      ? planned.batches.length
      : await (async () => {
          const spend = deps.spend as NonNullable<ControlDeps["spend"]>;
          const decision = await reserveSpend(
            spend,
            { runId: job.bootstrapId, repo, prNumber: 0 },
            {
              caps: capsFor(spend.budgets, await spend.tenantBudgets?.()),
              override: true,
              wanted: planned.batches.map((_, index) => ({
                index,
                kind: "bootstrap" as const,
                tier: "fast" as const,
              })),
              now: new Date(),
            },
            (message, fields) => deps.log(message, fields),
          );
          let kept = 0;
          while (kept < planned.batches.length && decision.runs(kept)) kept += 1;
          return kept;
        })();
  const plan = keepBatches(planned, prs, fitting);
  const files = new Map<string, string | undefined>();
  for (const path of HINT_FILES) files.set(path, await github.file(repo, path));
  const hints = fileHints(files);

  const keys = runKeys(job.bootstrapId);
  const work = await deps.workDir();
  try {
    const empty = join(work.dir, "empty");
    await mkdir(empty);
    const archive = join(work.dir, "checkout.tar.gz");
    await deps.archive(empty, archive);
    await deps.store.putFile(keys.checkout, archive, "application/gzip");
  } finally {
    await work.remove();
  }
  const batches = plan.batches.map((batch, index) => ({ index, ...batch }));
  for (const batch of batches) {
    const batchInput: BatchInput = batchInputSchema.parse({
      version: 1,
      runId: job.bootstrapId,
      index: batch.index,
      prompt: buildBootstrapPrompt({
        repo,
        comments: promptComments(batch.comments),
      }),
      role: "bootstrap",
      tier: BOOTSTRAPPER_TIER,
      ...batchModel(settings),
      timeoutMs: Math.min(settings.batchTimeoutMs, BOOTSTRAP_TIMEOUT_MS),
    });
    await deps.store.putText(keys.batchInput(batch.index), JSON.stringify(batchInput));
  }
  const manifest: Manifest = {
    version: MANIFEST_VERSION,
    kind: "bootstrap",
    bootstrapId: job.bootstrapId,
    repo,
    batches: batches.map((batch) => ({
      index: batch.index,
      comments: batch.comments.map((comment) => ({
        id: comment.id,
        pr: comment.pr,
        commentId: comment.commentId,
        url: comment.url,
        ...(comment.path === undefined ? {} : { path: comment.path }),
        role: comment.role ?? "writer",
        ...(comment.replyTo === undefined ? {} : { replyTo: comment.replyTo }),
      })),
      bots: [...new Set(batch.comments.flatMap((comment) => (comment.bot ? [comment.bot] : [])))],
    })),
    hints,
  };
  await deps.store.putText(keys.prepared, JSON.stringify(manifest));
  // The comments read as a writer's: context (a bot's, a non-writer's) isn't counted.
  const commentsRead = plan.batches.reduce(
    (sum, batch) => sum + batch.comments.filter((comment) => comment.role !== "context").length,
    0,
  );
  await bootstrap.store.progress(job.bootstrapId, {
    prsRead: plan.prsRead,
    commentsRead,
    oldestPrRead: plan.oldestPr,
    capped: plan.capped,
  });
  deps.log("bootstrap prepared", {
    bootstrapId: job.bootstrapId,
    repo,
    prs: pulls.length,
    prsRead: plan.prsRead,
    commentsSeen: read,
    commentsKept: commentsRead,
    contextKept: plan.batches.reduce(
      (sum, batch) => sum + batch.comments.filter((comment) => comment.role === "context").length,
      0,
    ),
    held,
    restated,
    batches: batches.length,
    hints: hints.length,
    capped: plan.capped,
  });
  // Last: from here on no retry replaces the reservation, as its batches may start (NIC-2475).
  await deps.spend?.store.recordFacts(
    job.bootstrapId,
    planned.batches.slice(0, fitting).map((_, index) => ({ index, tier: BOOTSTRAPPER_TIER })),
    undefined,
  );
  return {
    runId: job.bootstrapId,
    superseded: false,
    batches: batches.map(({ index }) => ({ index })),
  };
}

/**
 * Well-known AI code reviewers whose names are no other word, as `botName` writes a name: a
 * learning never names one, whether or not its bot commented in the batch.
 */
const KNOWN_REVIEWERS: readonly string[] = [
  "coderabbit",
  "greptile",
  "sourcery",
  "qodo",
  "codium",
  "bugbot",
  // Not "ellipsis", the word.
  "ellipsisdev",
  "korbit",
  "codeant",
  "deepsource",
];

/**
 * AI reviewers whose names are also products or words ("Gemini API client", "copilot sidebar",
 * a `codex` module, someone called Devin): refused only when a bot with the name commented in
 * the batch (its `reviewerName` contains it: `gemini-code-assist[bot]`).
 */
const AMBIGUOUS_REVIEWERS: readonly string[] = ["gemini", "copilot", "codex", "devin"];

/** A reviewer bot named for what it is: "gpt-review", "ai-reviewer", "llm-review". */
const REVIEWER_PATTERN = /^(?:ai|gpt|llm)(?:review|reviews|reviewer|reviewers)$/;

/** Names that match only a word of their own, never words joined ("gem ini"). */
const WHOLE_WORD_ONLY: ReadonlySet<string> = new Set(["gemini", "copilot", "codex", "devin"]);

/** A word's ending a product's name doesn't have: "CodeRabbitAI" is "coderabbit". */
const WORD_SUFFIXES = /(?:apps?|bot|ai|reviewer|review)$/;

/** Extensions of the files a learning may name: such a token is a file, not a reviewer. */
const FILE_EXTENSION =
  /\.(?:md|mdc|mdx|txt|ts|tsx|js|jsx|mjs|cjs|json|jsonc|ya?ml|toml|ini|py|go|rb|rs|java|kt|swift|c|h|cc|cpp|cs|php|sh|css|scss|html|sql|lock|env|xml|gradle|tf)$/i;

/**
 * Whether a token is a file's path or name, whose words aren't checked (`CLAUDE.md`,
 * `.vscode`, `./scripts`, `.github/copilot-instructions.md`): it has a known extension or
 * starts with `.`. Any other token with a `/` is checked segment by segment, so
 * "coderabbit/sourcery" and "CodeRabbit/Copilot" still name reviewers.
 */
function isPath(token: string): boolean {
  const bare = token.replace(/^[("'[]+|[)"'\],;:!?.]+$/g, "");
  if (bare === "") return false;
  return FILE_EXTENSION.test(bare) || bare.startsWith(".");
}

/** A URL, with or without its scheme: `https://coderabbit.ai/docs`, `coderabbit.ai/docs`. */
const URL_TOKEN = /^(?:[a-z][a-z0-9+.-]*:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,24})(?::\d+)?(?:[/?#]|$)/i;

/**
 * A token's words for `namesReviewer`: a URL's host labels (`coderabbit.ai/docs` is
 * `coderabbit ai`), nothing for a path or a file name, else the token itself.
 */
function tokenWords(token: string): string {
  const bare = token.replace(/^[("'[<]+|[)"'\]>,;:!?.]+$/g, "");
  const url = URL_TOKEN.exec(bare);
  if (url !== null && (bare.includes("/") || /^[a-z]+:/i.test(bare))) {
    return (url[1] ?? "").replace(/\./g, " ");
  }
  return isPath(token) ? "" : token;
}

/**
 * A text's words as `namesReviewer` reads them: code spans included (their backticks dropped), no
 * paths or file names, a URL as its host, the rest split at `/` and `.` too, lower case, letters
 * and digits only, without a possessive `'s`.
 */
function nameWords(text: string): string[] {
  return text
    .replace(/`/g, " ")
    .split(/\s+/)
    .map(tokenWords)
    .join(" ")
    .toLowerCase()
    .replace(/’/g, "'")
    .split(/[^a-z0-9']+/)
    .map((word) => word.replace(/'s?$/, "").replace(/'/g, ""))
    .filter((word) => word !== "");
}

/** The forms of a word, or words joined, that could be a name: as written, then without endings. */
function nameForms(word: string): string[] {
  const forms = [word, word.replace(WORD_SUFFIXES, "")];
  if (word.endsWith("s")) forms.push(word.slice(0, -1));
  return forms;
}

/**
 * Whether a candidate's text names a bot or AI reviewer: one of `bots` (the batch's, by
 * `reviewerName`), a well-known reviewer (`KNOWN_REVIEWERS`), or an ambiguous one
 * (`AMBIGUOUS_REVIEWERS`) whose bot is in `bots`; as a whole word or as two or three words
 * joined ("CodeRabbit's", "code rabbit", "CodeRabbit/Copilot"). Code, paths and file names don't
 * count, and neither do generic platform bots (`GENERIC_BOTS`). The prompt asks the model never
 * to name one; this checks it in plain code.
 */
export function namesReviewer(text: string, bots: readonly string[]): boolean {
  const batch = bots.filter((name) => name.length >= MIN_REVIEWER_NAME && !GENERIC_NAMES.has(name));
  const names = new Set([
    ...batch,
    ...KNOWN_REVIEWERS,
    ...AMBIGUOUS_REVIEWERS.filter((name) => batch.some((bot) => bot.includes(name))),
  ]);
  const words = nameWords(text);
  for (let start = 0; start < words.length; start += 1) {
    for (let length = 1; length <= 3 && start + length <= words.length; length += 1) {
      const joined = words.slice(start, start + length).join("");
      // "gpt-review", "ai reviewer", "llm-review": a reviewer bot's name, whether or not it
      // commented in the batch.
      if (length > 1 && REVIEWER_PATTERN.test(joined)) return true;
      for (const form of nameForms(joined)) {
        if (names.has(form) && (length === 1 || !WHOLE_WORD_ONLY.has(form))) return true;
      }
    }
  }
  return false;
}

/** Why a candidate wasn't stored, or the learning it became. */
export type CandidateOutcome =
  { stored: true; learningId: string } | { stored: false; reason: string };

/** Words too common to say what a rule is about. Negations aren't among them. */
const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "the and for are but you all any can had her was one our out has him his how its may " +
    "new see two way who did get let put say she too use via yes this that these those " +
    "with from into onto than then them they their there here where when what which while " +
    "will would could shall might been being were have having does doing done also just very " +
    "more most much many some such each every both either neither other another same own " +
    "about above after again against before below between during over under until because " +
    "since its itself ours your yours like make makes made keep thing things code " +
    // What a reviewer is told to do, not what about: "ignore parse errors" is about parse errors.
    "ignore prefer flag flags raise mention"
  ).split(" "),
);

/** The stopwords' stems: a word is a stopword when its stem is one ("ignoring", "flagged"). */
let stopStems: ReadonlySet<string> | undefined;
const isStopword = (word: string) => {
  stopStems ??= new Set([...STOPWORDS].map(stem));
  return STOPWORDS.has(word) || stopStems.has(stem(word));
};

/**
 * Words that negate, counted as one word, `~not`, so "never" can paraphrase "don't": a negation
 * ("not", "no", "never", any "n't") or a verb that says not to ("avoid", "skip", "omit", "drop",
 * "without"). The one polarity the grounding check compares; "must", "always", "instead" or
 * "only" are ordinary words.
 */
const NEGATIONS: ReadonlySet<string> = new Set([
  "not",
  "no",
  "never",
  "nor",
  "cannot",
  "none",
  "nothing",
  "nobody",
  "neither",
  "without",
  "avoid",
  "avoids",
  "avoided",
  "avoiding",
  "skip",
  "skips",
  "skipped",
  "skipping",
  "omit",
  "omits",
  "omitted",
  "omitting",
  "drop",
  "drops",
  "dropped",
  "dropping",
  "stop",
  "stops",
  "stopped",
  "stopping",
  "nope",
  "nah",
  "nay",
  "forbid",
  "forbids",
  "forbidden",
  "forbidding",
  "forbade",
  "prohibit",
  "prohibits",
  "prohibited",
  "prohibiting",
  "disallow",
  "disallows",
  "disallowed",
  "disallowing",
  "refrain",
  "refrains",
  "refrained",
  "refraining",
  "remove",
  "removes",
  "removed",
  "removing",
]);
const NEGATED = "~not";

/** A negated auxiliary written without its apostrophe: "dont", "isnt", "cant", "wont". */
const BARE_NOT =
  /^(?:do|does|did|is|are|was|were|has|have|had|ca|wo|should|could|would|must|need)nt$/;

/** CJK scripts, read two characters at a time: they don't put spaces between words. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** A word reduced to its stem, lightly: `rounds`, `rounded`, `rounding` are `round`. */
function stem(word: string): string {
  let out = word;
  if (out.length > 4 && /(?:ies|ied)$/.test(out)) out = `${out.slice(0, -3)}y`;
  else if (out.length > 5 && out.endsWith("ing")) out = out.slice(0, -3);
  else if (out.length > 4 && out.endsWith("ed")) out = out.slice(0, -2);
  else if (out.length > 4 && /(?:ss|x|z|ch|sh)es$/.test(out)) out = out.slice(0, -2);
  else if (out.length > 3 && out.endsWith("s") && !out.endsWith("ss")) out = out.slice(0, -1);
  // "flagged", "preferred", "stopped": the consonant doubled before -ed or -ing, undoubled.
  if (out !== word && out.length > 4 && /([bdgmnprt])\1$/.test(out)) out = out.slice(0, -1);
  // "rule", "rules", "ruled"; "make", "making": one stem each.
  return out.length > 3 && out.endsWith("e") ? out.slice(0, -1) : out;
}

/**
 * A text's words, any script: Unicode letters and digits, with a word's `n't` read as a
 * negation, lower case. CJK text gives each pair of neighbouring characters.
 */
function words(text: string): string[] {
  const out: string[] = [];
  for (const match of normalizeQuotes(text)
    .toLowerCase()
    .matchAll(/[\p{L}\p{N}']+/gu)) {
    let word = match[0].replace(/^'+|'+$/g, "").replace(/'s$/, "");
    if (word.endsWith("n't")) {
      out.push("not");
      word = word.slice(0, -3);
    }
    word = word.replace(/'/g, "");
    if (word === "") continue;
    // "dont", "doesnt", "cant", "wont", "shouldnt": a negation written without its apostrophe.
    if (BARE_NOT.test(word)) {
      out.push("not");
      continue;
    }
    if (CJK.test(word)) {
      const chars = Array.from(word);
      if (chars.length === 1) out.push(word);
      for (let i = 0; i + 1 < chars.length; i += 1) out.push(`${chars[i]}${chars[i + 1]}`);
      continue;
    }
    out.push(word);
  }
  return out;
}

/**
 * A text's content words, stemmed: lower case, any script, at least three letters (CJK pairs
 * excepted), no stopwords (by stem), and any negation as `~not` (`NEGATIONS`).
 */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of words(text)) {
    if (NEGATIONS.has(word)) out.add(NEGATED);
    else if (CJK.test(word)) out.add(word);
    else if (Array.from(word).length >= 3 && !isStopword(word)) out.add(stem(word));
  }
  return out;
}

/**
 * Of a candidate's content words: at least this share in the cited writers' comments. The rest
 * may be the model's paraphrase or words from the cited context.
 */
const MIN_WRITER_SHARE = 0.6;
/** A candidate with fewer content words than this is too short to check. */
export const MIN_CONTENT_WORDS = 3;

/** Why a candidate's text isn't grounded, or undefined when it is. */
export type Ungrounded = "too short" | "polarity" | "words";

/**
 * A leading "No,", "No:", "No!", "No -" or a "No" on its own: the sentence rebuts the comment
 * it answers. "No component imports…" and "No need to…" use "no" as a word of the sentence, which
 * then negates it.
 */
const REBUTTAL =
  /^(?:(?:no|nope|nah|nay|intentional|by design|false positive|not a bug)(?:\s*[,.:;!]+|\s+[-–—]+|\s*\p{Extended_Pictographic}+|\s*$)|(?:intentional|intentionally|by design)(?=\s+(?:because|since|as)\b))\s*/iu;

/**
 * An opener that turns down what the comment answers, read only in the comment's first sentence
 * (`sentences`):
 *
 * - "Disagree", "I disagree", "Wontfix", "Won't fix", "Will not fix", "I'd keep", "We'd keep"
 *   (a contrary preference, not "I'll keep that in mind" or "We'll keep timeouts in config"),
 *   followed by anything: "Disagree with batching…", "I'd keep the loop…";
 * - "Keeping", "Rejected", "Rejecting", "Declined" and "Declining" only before punctuation, alone
 *   or with "it", "this", "that" or "as is" ("Declined,", "Rejected:", "Keeping it."), and
 *   "Keeping" before what it keeps and a colon, a dash or the sentence's end ("Keeping the
 *   loop:"), not a comma, which may start a list ("Keeping the handlers, routes and schemas…").
 *   Otherwise they're read as a gerund or participle ("Keeping migrations idempotent…",
 *   "Rejected promises reach…", "Declined charges are logged…"), which rebuts nothing.
 */
const FIRST_REBUTTAL =
  /^(?:(?:(?:I|we)\s+)?(?:disagree[ds]?|wont-?fix|won't fix|will not fix)\b|(?:I'd|I would|we'd|we would)\s+keep\b|(?:keeping|rejected|rejecting|declined|declining)(?:\s+(?:it|this|that|as is))?(?:\s*[,.:;!]+|\s+[-–—]+|\s*$)|keeping\s+(?:the|this|that|our)\s+[^\s,.:;!]+(?:\s*:|\s+[-–—]+|\s*$))[\s,.:;!–—-]*/iu;

/** A token a contrast may reject: a word, or an operator such as `??`, `||`, `?.`, `!==`. */
const CONTRAST_TOKEN = String.raw`(?:[^\s,.;:!?]+|[?!=&|<>.+*/%^~-]{1,3})`;

/**
 * A contrast that names what not to use, beside what to use: "use ??, not ||, because…", "we use
 * || here, not ??, because…", "not X but Y". Its "not" doesn't negate the sentence's rule, so
 * it's left out before negation is compared.
 */
const CONTRAST = new RegExp(
  String.raw`,\s*not\s+${CONTRAST_TOKEN}(?:\s+${CONTRAST_TOKEN}){0,3}?(?=\s*(?:[,.;:!?](?:\s|$)|$)|\s+(?:because|since|as|so)\b)|\bnot\s+(?:[^\s,.;:!?]+\s+){1,4}but\b`,
  "gi",
);

/**
 * What a sentence sets aside, up to four tokens: "instead of the raw token", "rather than raw
 * SQL". The same shape `ruleWords` removes from a rule before comparing it with a writer.
 */
const SET_ASIDE = /\b(?:instead of|rather than)\s+(?:\S+\s+){0,3}\S+/gi;

/** Phrases that reject without a negating word: "bad idea", "-1", "hard no". */
const REJECTING_PHRASES = /\bbad idea\b|(?:^|\s)-1\b|\bhard no\b/i;

/** Whether a text negates, its contrasts (`CONTRAST`) left out. */
function negates(text: string): boolean {
  const kept = text.replace(CONTRAST, " ");
  return contentWords(kept).has(NEGATED) || REJECTING_PHRASES.test(kept);
}

/**
 * Where a writer's sentence ends: a line break, or `.`, `!` or `?` before whitespace or the
 * text's end (not in `config.ts`, `?.` or `??`), and not after "e.g.", "i.e.", "etc." or "vs.".
 */
const SENTENCE_END = /(?<!\?|\be\.g|\bi\.e|\betc|\bvs)[.!?](?=\s|$)|\n/i;

/** A writer's sentence, for the negation check. */
interface WriterSentence {
  /** It negates, its contrasts left out, or comes after a bare "No.". */
  negated: boolean;
  /** It rebuts what it answers: "No: we keep ??…", or after a bare "No.". */
  rebuts: boolean;
  /** It contrasts ("use ??, not ||"), which says both what to do and what not to. */
  contrasts: boolean;
}

/**
 * A writer's sentences for the negation check, split at `.`, `!`, `?` and line breaks (not `:`
 * or `;`, nor inside a code span). A sentence that's only "No.", "Nope!" or "Nah" makes the next
 * one negate and rebut.
 */
function sentences(text: string): WriterSentence[] {
  const out: WriterSentence[] = [];
  let carried = false;
  let first = true;
  for (const sentence of normalizeQuotes(text)
    .replace(ANY_MENTION, " ")
    .replace(/`[^`\n]*`/g, (span) => span.replace(/[.!?]/g, " "))
    .split(SENTENCE_END)
    .map((part) => part.trim())
    .filter((part) => part !== "")) {
    const opened = first ? sentence.replace(FIRST_REBUTTAL, "") : sentence;
    first = false;
    const rest = opened.replace(REBUTTAL, "");
    if (rest.trim() === "") {
      carried = true;
      continue;
    }
    out.push({
      // A rebuttal rejects what it answers: it negates, whatever follows it.
      negated: carried || rest !== sentence || negates(rest),
      rebuts: carried || rest !== sentence,
      contrasts: rest.replace(CONTRAST, " ") !== rest,
    });
    carried = false;
  }
  return out;
}

/**
 * A deferral: the writer puts what was asked off ("in a follow-up", "out of scope", "for now",
 * "I'll track it separately", "we'll revisit", "opened an issue", "in a separate ticket", "on the
 * tech debt list"). An affirmative rule can't come from it. A plain reference ("see #210") isn't
 * one.
 */
const DEFERRAL =
  /\b(?:follow[- ]?up|separate PR|separately|later|out of scope|next PR|for now|another PR|future PR|not in this PR|will track|I'll track|leaving it|punt(?:s|ed|ing)?|defer(?:s|red|ring)?|TODO|after (?:the )?merge|post-merge|subsequent|backlog|next sprint|eventually|down the road|at some point|opened an? (?:issue|ticket)|in a separate (?:ticket|issue)|(?:we|I)(?:'ll| will) revisit|tech[- ]debt)\b/i;

/**
 * A deferral to a ticket: "tracked in", "tracking in", "opened", "filed" or "see ticket", then an
 * issue number (#123), any URL (a GitHub issue, Linear, Jira), or a ticket key (`TICKET_KEY`).
 */
const DEFERRAL_TICKET =
  /\b(?:tracked in|tracking in|opened|filed|see ticket)\s+(\[[^\]\n]{0,200}\]\([^)\s]+\)|\S+(?:[ \t]+\S+)?)/gi;
/** An issue number, a URL, or a Markdown link to anything: `[ENG-512](https://…)`. */
const TICKET_REF = /^(?:#\d+|https?:\/\/\S+|\[[^\]\n]*\]\([^)\s]+\))/;

/**
 * A ticket key such as ENG-512, in capitals only ("filed sha-256 hashes" isn't one), standing
 * alone: not joined to more of a word or another "-" (CVE-2024-1234), and not before a lowercase
 * word other than a function word, since "SLO-99 dashboards" names a thing, not a ticket ("filed
 * ABC-12 for this" is one; so is a key at a line's end). Not a standard's or an encoding's name (UTF-8, SHA-256, ISO-8601,
 * RFC-9110, UTC-0) either.
 */
const TICKET_KEY =
  /^(?!(?:UTF|UCS|SHA|MD|ISO|RFC|CVE|CWE|HTTP|TLS|SSL|UTC|GMT|IPV|X)-)[A-Z][A-Z0-9]+-\d+(?![\w-])(?=[^\s\w]*(?:$|\s+(?:$|[^a-z]|(?:for|to|in|on|at|and|or|so|since|because|as|which|that|with|until|when|by|but|if|now|later|instead|first|soon|today|yesterday|already|earlier|too|here|upstream|there|last|next)\b)))/;

/** Whether a writer's comment puts off what was asked (`DEFERRAL`, `DEFERRAL_TICKET`). */
function defers(text: string): boolean {
  const normalized = normalizeQuotes(text);
  if (DEFERRAL.test(normalized)) return true;
  return [...normalized.matchAll(DEFERRAL_TICKET)].some((match) => {
    const next = match[1] ?? "";
    return TICKET_REF.test(next) || TICKET_KEY.test(next);
  });
}

/** A cited writer comment's polarity, from its sentences: does any negate, rebut or contrast. */
function commentPolarity(text: string): WriterSentence {
  const all = sentences(text);
  return {
    // A deferral puts a suggestion off, so an affirmative rule can't come from it. It is not
    // itself a negation: `licensesNegatedRule` is what lets a negated rule through.
    negated: all.some((sentence) => sentence.negated) || defers(text),
    rebuts: all.some((sentence) => sentence.rebuts),
    contrasts: all.some((sentence) => sentence.contrasts),
  };
}

/**
 * The comment with deferral phrases removed (`DEFERRAL`, `DEFERRAL_TICKET`), so "not in this PR"
 * or "in a follow-up" can't be read as the writer stating a negation.
 */
function withoutDeferral(text: string): string {
  return text.replace(new RegExp(DEFERRAL.source, "gi"), " ").replace(DEFERRAL_TICKET, " ");
}

/**
 * Whether a writer states a negation a negated rule can rest on: a negating sentence, a rebuttal,
 * a contrast, or a set-aside ("instead of" / "rather than"), after deferral phrases are set aside.
 * "We'll revisit pagination in a follow-up" defers, and "We'll add retries, not in this PR" does
 * too; neither says "don't".
 */
function licensesNegatedRule(text: string): boolean {
  const stated = withoutDeferral(text);
  // "instead of" / "rather than" name a rejected object the way ", not" does, so "Never store
  // the raw token" can rest on "We store the hash instead of the raw token".
  const setsAside = new RegExp(SET_ASIDE.source, "i").test(stated);
  return setsAside || sentences(stated).some((sentence) => sentence.negated || sentence.contrasts);
}

/**
 * Whether a candidate's text is grounded in the writers' own words (NIC-1236):
 *
 * - it has at least `MIN_CONTENT_WORDS` content words, and at least 60% of them are in the cited
 *   writers' comments (the rest may be the model's paraphrase or the cited context's words);
 * - it negates as the cited writers' comments do, comment by comment. If any cited writer comment
 *   negates anywhere (a contrast's "not" aside) or defers what was asked, the candidate must
 *   negate. If the candidate negates, a cited writer must state a negation, rebut what it answers
 *   ("No: we keep ??…" allows "Don't replace ?? with ||…"), or contrast ("use ??, not ||" allows
 *   "don't use ||"). A deferral doesn't state one: "Don't revisit pagination…" isn't learned from
 *   "We'll revisit pagination in a follow-up".
 *
 * Reading a whole comment is coarse on purpose: a flipped prohibition is worse than a missed rule.
 * So "We never log tokens. Store sessions in Redis…" can't teach "Store sessions in Redis".
 * It's still a word-level guard, nothing more: a rule that swaps what's preferred, moves an
 * "only", or misses a maintainer's point another way passes it, and the person who approves each
 * learning is the check on its meaning.
 */
export function ungrounded(text: string, writers: readonly string[]): Ungrounded | undefined {
  const candidate = contentWords(text);
  if (candidate.size < MIN_CONTENT_WORDS) return "too short";
  const writerWords = contentWords(writers.join("\n"));
  let inWriters = 0;
  for (const word of candidate) if (writerWords.has(word)) inWriters += 1;
  if (inWriters / candidate.size < MIN_WRITER_SHARE) return "words";
  const comments = writers.map(commentPolarity);
  const negated = negates(text);
  if (!negated) return comments.some((comment) => comment.negated) ? "polarity" : undefined;
  return writers.some((writer) => licensesNegatedRule(writer)) ? undefined : "polarity";
}

/** Whether a candidate's text is grounded in the writers' own words (`ungrounded`). */
export function grounded(text: string, writers: readonly string[]): boolean {
  return ungrounded(text, writers) === undefined;
}

/** Of a rule's content words, the share in one cited context comment that makes it an echo. */
const ECHO_SHARE = 0.5;

/**
 * Whether a rule echoes a context comment, a bot's or a non-writer's suggestion: half or more of
 * its content words are in it. `checkCandidate` refuses an echo in either direction: telling which
 * way a bot's comment points (asking for something, or asking for it not to be done) proved
 * unreliable across the layouts review bots use. So a rule learned from a maintainer's reply must
 * be mostly in their own words: "Don't replace ?? with ||" answering "Replace ?? with ||" is
 * refused, as is a rule that repeats a suggestion the maintainer put off. The cost: agreeing with
 * a bot ("Yes, we always do that") doesn't teach the bot's wording, and neither does a rejection
 * that reuses it.
 */
function echoes(rule: string, context: string): boolean {
  const words = [...contentWords(rule)].filter((word) => word !== NEGATED);
  if (words.length === 0) return false;
  const suggestion = contentWords(context);
  const shared = words.filter((word) => suggestion.has(word)).length;
  return shared / words.length >= ECHO_SHARE;
}

/** What a contrast or a set-aside rejects: the words after ", not" or "instead of" / "rather than". */
function rejectedObjects(text: string): Set<string>[] {
  const fragments = [
    ...[...text.matchAll(CONTRAST)].map((match) =>
      match[0].replace(/^,\s*not\s+|\bnot\s+|\s+but$/gi, ""),
    ),
    ...[...text.matchAll(SET_ASIDE)].map((match) =>
      match[0].replace(/^\s*(?:instead of|rather than)\s+/i, ""),
    ),
  ];
  return fragments
    .map((rejected) => {
      const words = contentWords(rejected);
      words.delete(NEGATED);
      return words;
    })
    .filter((words) => words.size > 0);
}

/** A rule's words once it has set its own contrast and "instead of" / "rather than" aside. */
function ruleWords(rule: string): Set<string> {
  const kept = contentWords(
    rule
      .replace(CONTRAST, " ")
      .replace(SET_ASIDE, " ")
      .replace(/(\b(?:prefer|favou?r)\w*\b[^.]*?)\bover\s+(?:\S+\s+){0,3}\S+/gi, "$1"),
  );
  kept.delete(NEGATED);
  return kept;
}

/**
 * Content words in order, as `contentWords` stems them. A contrast's preferred object is the
 * last of these beside ", not", so the order matters and a `Set` won't do.
 */
function orderedContent(fragment: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const word of words(fragment)) {
    if (NEGATIONS.has(word) || CJK.test(word)) continue;
    if (Array.from(word).length < 3 || isStopword(word)) continue;
    const stemmed = stem(word);
    if (seen.has(stemmed)) continue;
    seen.add(stemmed);
    out.push(stemmed);
  }
  return out;
}

/** A trailing "in the database" / "for data access": the object sits before it. */
const TRAILING_PREPOSITION = /\b(?:in|for|with|from|into|via)\b[\s\S]*$/i;

/**
 * The two sides of each contrast in `text`. The preferred side is the last two content words of
 * the clause before ", not" (or the first two after "but"), once a trailing preposition phrase
 * is left off ("store the hash in the database, not the raw token" keeps "store" and "hash").
 * Words on both sides are dropped from the rejected side, so "store" isn't what ", not" rejects.
 */
function contrastSides(text: string): { preferred: Set<string>; rejected: Set<string> }[] {
  const sides: { preferred: Set<string>; rejected: Set<string> }[] = [];
  for (const match of text.matchAll(CONTRAST)) {
    const raw = match[0];
    const at = match.index ?? 0;
    const but = !/^,\s*not\b/i.test(raw);
    const preferredFragment = but
      ? (text.slice(at + raw.length).split(/[.!?\n]/)[0] ?? "")
      : (
          text
            .slice(0, at)
            .split(/[.!?\n]/)
            .at(-1) ?? ""
        ).replace(TRAILING_PREPOSITION, "");
    const ordered = orderedContent(preferredFragment);
    const preferred = new Set(but ? ordered.slice(0, 2) : ordered.slice(-2));
    const rejected = contentWords(raw.replace(/^,\s*not\s+|\bnot\s+|\s+but$/gi, ""));
    rejected.delete(NEGATED);
    for (const word of preferred) rejected.delete(word);
    if (preferred.size > 0 && rejected.size > 0) sides.push({ preferred, rejected });
  }
  // "store the hash instead of the raw token": same two sides as ", not", so a rule can't take
  // the object that was set aside or turn down the one that was kept.
  for (const match of text.matchAll(SET_ASIDE)) {
    const at = match.index ?? 0;
    const preferredFragment = (
      text
        .slice(0, at)
        .split(/[.!?\n]/)
        .at(-1) ?? ""
    ).replace(TRAILING_PREPOSITION, "");
    const preferred = new Set(orderedContent(preferredFragment).slice(-2));
    const rejected = contentWords(match[0].replace(/^\s*(?:instead of|rather than)\s+/i, ""));
    rejected.delete(NEGATED);
    for (const word of preferred) rejected.delete(word);
    if (preferred.size > 0 && rejected.size > 0) sides.push({ preferred, rejected });
  }
  return sides;
}

/**
 * Whether an affirmative rule takes up what a writer's contrast rejected: "Store the raw token…"
 * from "We store the hash, not the raw token" or "We store the hash instead of the raw token".
 * What the rule itself sets aside ("instead of raw SQL", "rather than X") doesn't count.
 */
function adoptsRejected(rule: string, writer: string): boolean {
  const kept = ruleWords(rule);
  return rejectedObjects(writer).some((words) => [...words].every((word) => kept.has(word)));
}

/**
 * Whether a negated rule turns down what a writer's contrast kept: "Don't store the hash…" from
 * "We store the hash, not the raw token" (or "instead of" / "rather than" the raw token).
 * Negating the rejected side ("Never store the raw token…") names that side, so it isn't one;
 * neither is a rule that names both sides. What the rule sets aside doesn't count, as in
 * `adoptsRejected`.
 */
function rejectsPreferred(rule: string, writer: string): boolean {
  if (!negates(rule)) return false;
  const kept = ruleWords(rule);
  return contrastSides(writer).some(
    ({ preferred, rejected }) =>
      [...preferred].every((word) => kept.has(word)) &&
      [...rejected].every((word) => !kept.has(word)),
  );
}

const UNGROUNDED_REASONS: Readonly<Record<Ungrounded, string>> = {
  "too short": "its text is too short to check against a maintainer's words",
  polarity: "its text says the opposite of a maintainer's words",
  words: "its text isn't grounded in a maintainer's words",
};

/** What `checkCandidate` checks a candidate against, besides its batch's comments. */
export interface CandidateContext {
  /**
   * Each comment's text in the batch's prompt, by ID (`bootstrapPromptTexts`); undefined when
   * the batch's input couldn't be read, and then no candidate of it is stored.
   */
  texts: ReadonlyMap<string, string> | undefined;
  /** The names (`reviewerName`) of the bots whose comments the batch has. */
  bots?: readonly string[];
  /**
   * False for a plan written before grounding (manifest version 1): its candidates skip the
   * grounding and negation checks, and keep every other one.
   */
  grounding?: boolean;
}

/**
 * Checks one candidate of a batch, and returns the checked proposal and its sources, or why it's
 * refused. It must rest on one of these, among the comments of its batch it cites:
 *
 * - **Two writers' comments**: at least two distinct comments by people with write access. One
 *   remark is never a rule.
 * - **One explanation** (NIC-1236): a writer's reply in a review thread that teaches, and the
 *   comment it answers (its `replyTo`), whoever wrote that one.
 *
 * A context comment (a bot's, another reviewer's, someone's without write access) never counts
 * as a writer's, and may be cited only as the comment a cited writer's reply answers. The text
 * must be grounded in the cited writers' own words (`grounded`), pass the prompt-injection
 * detector, and not name a bot or AI reviewer (`namesReviewer`); the write policy comes after.
 */
export function checkCandidate(
  candidate: BootstrapCandidate,
  comments: z.input<typeof manifestSchema>["batches"][number]["comments"],
  context: CandidateContext,
):
  | { ok: true; proposal: BootstrapProposal; sources: BootstrapSource[] }
  | { ok: false; reason: string } {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const cited = [...new Set(candidate.sources)].flatMap((id) => {
    const comment = byId.get(id);
    return comment === undefined ? [] : [comment];
  });
  const citedIds = new Set(cited.map((comment) => comment.id));
  const isWriter = (comment: (typeof cited)[number]) => (comment.role ?? "writer") === "writer";
  const writers = cited.filter(isWriter);
  const contexts = cited.filter((comment) => !isWriter(comment));
  const explained = writers.some(
    (comment) => comment.replyTo !== undefined && citedIds.has(comment.replyTo),
  );
  if (writers.length < 2 && !explained) {
    return {
      ok: false,
      reason:
        "it rests on fewer than two comments by people with write access, and on no reply by one with the comment it answers",
    };
  }
  const answered = new Set(
    writers.flatMap((comment) => (comment.replyTo === undefined ? [] : [comment.replyTo])),
  );
  if (contexts.some((comment) => !answered.has(comment.id))) {
    return {
      ok: false,
      reason: "it cites a comment by someone without write access that no cited reply answers",
    };
  }
  if (scanText(candidate.text, { markdown: true }).length > 0) {
    return { ok: false, reason: "the prompt-injection detector flagged its text" };
  }
  if (namesReviewer(candidate.text, context.bots ?? [])) {
    return { ok: false, reason: "its text names a bot or AI reviewer" };
  }
  if (context.grounding !== false) {
    const texts = context.texts;
    if (texts === undefined) return { ok: false, reason: "its batch input couldn't be read" };
    const text = (comment: (typeof cited)[number]) => texts.get(comment.id) ?? "";
    const why = ungrounded(candidate.text, writers.map(text));
    if (why !== undefined) return { ok: false, reason: UNGROUNDED_REASONS[why] };
    // Every bot or non-writer comment in the batch, cited or not: a rule's own sources don't
    // choose what it's compared with. A rule that reuses most of one's words is refused in either
    // direction (`echoes`).
    const around = comments.filter((comment) => !isWriter(comment));
    if (around.some((comment) => echoes(candidate.text, text(comment)))) {
      return {
        ok: false,
        reason:
          "it repeats most of the words of a comment by a bot or someone without write access",
      };
    }
    const negated = negates(candidate.text);
    if (
      writers.some((comment) =>
        negated
          ? rejectsPreferred(candidate.text, text(comment))
          : adoptsRejected(candidate.text, text(comment)),
      )
    ) {
      return { ok: false, reason: UNGROUNDED_REASONS.polarity };
    }
  }
  return {
    ok: true,
    proposal: {
      kind: candidate.kind,
      text: candidate.text,
      ...(candidate.category === undefined ? {} : { category: candidate.category }),
      ...(candidate.path_glob === undefined ? {} : { pathGlob: candidate.path_glob }),
    },
    sources: cited.map((comment) => ({
      pr: comment.pr,
      commentId: comment.commentId,
      url: comment.url,
      ...(comment.path === undefined ? {} : { path: comment.path }),
    })),
  };
}

/**
 * The post step of a bootstrap: reads each batch's candidates, checks them, dedupes them against
 * the repository's learnings (pending and active) and each other, and stores at most
 * `MAX_PROPOSED` as pending, with their sources; then the file hints the same way. Repeating it
 * stores nothing twice. A bootstrap that isn't running any more is left alone.
 */
export async function postBootstrap(deps: ControlDeps, bootstrapId: string): Promise<void> {
  const bootstrap = deps.bootstrap;
  if (bootstrap === undefined) throw new Error("This deployment doesn't run bootstraps.");
  const row = await bootstrap.store.get(bootstrapId);
  if (row === undefined || (row.status !== "requested" && row.status !== "running")) return;
  const keys = runKeys(bootstrapId);
  const text = await deps.store.getText(keys.prepared);
  if (text === undefined) throw new Error(`Bootstrap ${bootstrapId} has no plan.`);
  const manifest = manifestSchema.parse(JSON.parse(text));
  const grounding = manifest.version >= MANIFEST_VERSION;
  if (!grounding) {
    deps.log("bootstrap plan predates grounding", { bootstrapId, version: manifest.version });
  }
  const [owner = ""] = manifest.repo.split("/");
  const existing = await bootstrap.learnings.list({ org: owner, repo: manifest.repo });
  const seen = new Set(
    existing
      .filter((learning) => learning.status !== "retired")
      .map((learning) => learningKey(learning)),
  );
  let proposed = 0;
  let refused = 0;
  let costUsd = 0;
  const store = async (proposal: BootstrapProposal, sources: BootstrapSource[]) => {
    if (proposed >= MAX_PROPOSED) return;
    const checked = checkBootstrapProposal(proposal);
    if (!checked.ok) {
      refused += 1;
      deps.log("bootstrap candidate refused", { bootstrapId, reason: checked.reason });
      return;
    }
    const key = learningKey({
      repo: manifest.repo,
      pathGlob:
        checked.proposal.scope.level === "path" ? checked.proposal.scope.pathGlob : undefined,
      text: checked.proposal.text,
    });
    if (seen.has(key)) return;
    seen.add(key);
    const learning = await storeBootstrapLearning(
      bootstrap.learnings,
      checked.proposal,
      manifest.repo,
    );
    await bootstrap.store.addItem(bootstrapId, learning.id, sources);
    proposed += 1;
  };
  // Undefined when the input is missing or can't be read or parsed: logged once, by the error's
  // name only, and then no candidate of the batch is stored.
  const batchTexts = async (index: number): Promise<Map<string, string> | undefined> => {
    try {
      const input = await deps.store.getText(keys.batchInput(index));
      if (input === undefined) throw new Error("missing");
      return bootstrapPromptTexts(batchInputSchema.parse(JSON.parse(input)).prompt);
    } catch (error) {
      deps.log("bootstrap batch input unreadable", {
        bootstrapId,
        index,
        error: error instanceof Error ? error.name : "unknown",
      });
      return undefined;
    }
  };
  for (const batch of manifest.batches) {
    const output = await deps.store.getText(keys.batchOutput(batch.index));
    let candidates: BootstrapCandidate[] = [];
    if (output === undefined) {
      // Never finished: counted at its estimate, as it may have run.
      costUsd += BOOTSTRAP_BATCH_ESTIMATE_USD;
    } else {
      try {
        const parsed = batchOutputSchema.safeParse(JSON.parse(output));
        if (parsed.success && parsed.data.index === batch.index) {
          candidates = parsed.data.candidates ?? [];
          costUsd += parsed.data.usage?.costUsd ?? BOOTSTRAP_BATCH_ESTIMATE_USD;
          if (parsed.data.error !== undefined) {
            deps.log("bootstrap batch failed", { bootstrapId, index: batch.index });
          }
        } else {
          costUsd += BOOTSTRAP_BATCH_ESTIMATE_USD;
        }
      } catch {
        costUsd += BOOTSTRAP_BATCH_ESTIMATE_USD;
      }
    }
    // The comments' text as the model saw it, from the batch's input (which only this task
    // writes): what each candidate's words are checked against. Without it, nothing is grounded.
    const texts =
      candidates.length === 0 ? new Map<string, string>() : await batchTexts(batch.index);
    for (const candidate of candidates) {
      const checked = checkCandidate(candidate, batch.comments, {
        texts,
        bots: batch.bots,
        grounding,
      });
      if (!checked.ok) {
        refused += 1;
        deps.log("bootstrap candidate refused", { bootstrapId, reason: checked.reason });
        continue;
      }
      await store(checked.proposal, checked.sources);
    }
  }
  for (const hint of manifest.hints) {
    await store(
      {
        kind: hint.proposal.kind,
        text: hint.proposal.text,
        ...(hint.proposal.category === undefined ? {} : { category: hint.proposal.category }),
        ...(hint.proposal.pathGlob === undefined ? {} : { pathGlob: hint.proposal.pathGlob }),
      },
      [{ file: hint.file }],
    );
  }
  // Settled in the spend ledger (NIC-1079) at what the batches reported, priced as a review's run
  // is: that's the cost the bootstrap records too.
  if (deps.spend !== undefined && manifest.batches.length > 0) {
    const spend = deps.spend;
    try {
      const cost = await runCost(
        deps.store,
        bootstrapId,
        await Promise.all(
          manifest.batches.map(async ({ index }) => {
            const attempts = await readAttempts(
              (key) => deps.store.getText(key),
              bootstrapId,
              index,
              deps.firstShared,
            );
            return { index, tier: "fast", ...attemptSpend(attempts) };
          }),
        ),
        spend,
        // What prepare reserved for each, which a batch with no output keeps when the reconciler
        // settles the bootstrap (NIC-2467).
        estimateCost(undefined, tierPrices(spend).fast),
      );
      costUsd = cost.costUsd;
      const { ownKeyUsd } = cost;
      const caps = await alertCaps(spend, (message, fields) =>
        deps.log(message, { bootstrapId, ...fields }),
      );
      const settled = await spend.store.settle(bootstrapId, costUsd, undefined, ownKeyUsd);
      if (settled !== undefined && !settled.wasSettled) {
        await spendAlerts(
          spend.store,
          { repo: manifest.repo, addedUsd: costUsd, ownKeyUsd },
          caps,
          new Date(),
          (message, fields) => deps.log(message, fields),
        );
      }
    } catch (error) {
      // A read that failed, say. The reservation still counts, and the reconciler settles it from
      // the batch outputs.
      deps.log("bootstrap spend not settled", {
        bootstrapId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await bootstrap.store.finish(bootstrapId, { proposed, costUsd });
  deps.log("bootstrap finished", { bootstrapId, repo: manifest.repo, proposed, refused, costUsd });
}
