import { readdir, readFile } from "node:fs/promises";
import { PROTECTED_CATEGORIES, SEVERITIES, severityRank } from "@lgtmoose/core";
import type { Repo } from "@lgtmoose/git";
import { parseDocument } from "yaml";
import { z } from "zod";
import { byCodeUnit, REGULAR_FILE } from "./conventions.js";

/**
 * Rule packs are markdown files with YAML front matter: the pack's id, title and rules, each
 * with a category, a default severity and a short example. The body after the front matter is
 * optional guidance for the whole pack. There are three sources:
 *
 * - built-in packs in the package's `rulepacks` folder;
 * - private packs in `rulepacks/private`, which a fork adds without changing code. Both ship in
 *   the control image, and both are trusted: they're written by whoever deploys LGTMoose;
 * - repo packs, `./rules/<name>.md` in the reviewed repo, named in its `.lgtmoose.yaml`. They're
 *   repository content, so they're read from the base branch (a PR can't change the rules it's
 *   reviewed against), capped in size, and shown to the model as untrusted data that can only
 *   add rules.
 *
 * `generic` and `security` are always on, whatever the repo's config says.
 */
export const RULE_PACK_DIR = new URL("../rulepacks/", import.meta.url);
export const PRIVATE_RULE_PACK_DIR = new URL("private/", RULE_PACK_DIR);

/** Packs a repo's config can't turn off. */
export const MANDATORY_RULE_PACKS = ["generic", "security"] as const;

export interface BuiltinRulePackSummary {
  id: string;
  title: string;
  description: string;
  mandatory: boolean;
}

/**
 * Built-in rule pack metadata catalog for onboarding & Lambda bundles without filesystem scans.
 * A unit test verifies every non-private markdown pack in `RULE_PACK_DIR` matches this catalog.
 */
export const BUILTIN_RULE_PACK_CATALOG: readonly BuiltinRulePackSummary[] = [
  {
    id: "generic",
    title: "Generic",
    description: "Rules for any language and any repo. Always on.",
    mandatory: true,
  },
  {
    id: "security",
    title: "Security",
    description: "Security rules beyond the generic pack, for any language. Always on.",
    mandatory: true,
  },
  {
    id: "typescript",
    title: "TypeScript",
    description: "Rules for TypeScript and JavaScript code.",
    mandatory: false,
  },
  {
    id: "react",
    title: "React",
    description: "Rules for React components and hooks.",
    mandatory: false,
  },
  {
    id: "node-api",
    title: "Node.js APIs",
    description: "Rules for Node.js HTTP APIs, workers and database code.",
    mandatory: false,
  },
  {
    id: "ci-cd",
    title: "CI and CD",
    description: "Rules for CI workflows, build scripts and deployment config.",
    mandatory: false,
  },
  {
    id: "agent-config",
    title: "Coding-agent configuration",
    description:
      "Rules for coding-agent settings, permissions, hooks, skills, MCP servers and instruction files.",
    mandatory: false,
  },
];

const VALID_BUILTIN_PACK_IDS = new Set(BUILTIN_RULE_PACK_CATALOG.map((pack) => pack.id));

/** Normalizes selected rule pack ids, preserving mandatory packs first and rejecting unknown ids. */
export function normalizeSelectedRulePacks(
  ids: readonly string[],
): { ok: true; rulepacks: string[] } | { ok: false; unknown: string[] } {
  const unknown: string[] = [];
  const selected: string[] = [...MANDATORY_RULE_PACKS];
  const seen = new Set<string>(selected);
  for (const raw of ids) {
    const id = raw.trim().toLowerCase();
    if (!VALID_BUILTIN_PACK_IDS.has(id)) {
      unknown.push(raw);
      continue;
    }
    if (!seen.has(id)) {
      seen.add(id);
      selected.push(id);
    }
  }
  return unknown.length > 0 ? { ok: false, unknown } : { ok: true, rulepacks: selected };
}

/** Limits for repo packs, which come from repository content. */
export const REPO_RULE_PACK_LIMITS = {
  /** Bytes in one pack file. A longer file is skipped, not cut: cut YAML doesn't parse. */
  maxBytes: 16 * 1024,
  maxFiles: 10,
  maxTotalBytes: 48 * 1024,
} as const;

export type RulePackSource = "builtin" | "private" | "repo";

export interface PackRule {
  id: string;
  category: string;
  severity: (typeof SEVERITIES)[number];
  rule: string;
  example: string;
}

export interface RulePack {
  /** The pack's id; for a repo pack, its path in the repo, such as `./rules/billing.md`. */
  id: string;
  title: string;
  source: RulePackSource;
  rules: PackRule[];
  /** The pack rendered as markdown for the prompt. */
  text: string;
}

/** Ids name files, but come from a repo's `.lgtmoose.yaml`, so they never name a path. */
const RULE_PACK_ID = /^[a-z0-9][a-z0-9-]*$/;
/** A repo pack entry in `.lgtmoose.yaml`: one file in the repo's `rules` folder, or all of them. */
const REPO_PACK_ENTRY = /^\.\/rules\/([a-z0-9][a-z0-9-]*|\*)\.md$/;

/** Text that isn't empty once whitespace and invisible characters are left out. */
const visibleText = z
  .string()
  .trim()
  .refine((text) => visibleStart(text) !== "", "can't be empty or only invisible characters");

const ruleSchema = z
  .object({
    id: z.string().regex(RULE_PACK_ID, "rule ids are lowercase letters, digits and hyphens"),
    // The same shape as a finding's rule_category, so a rule's category can be reported as is.
    category: z.string().regex(/^[a-z][a-z0-9_]*$/, "categories are lowercase snake_case"),
    severity: z.enum(SEVERITIES),
    rule: visibleText.max(1000),
    // Blank lines around the example are dropped, but not its first line's indentation.
    example: z
      .string()
      .transform((text) => text.replace(/^(?:[ \t]*(?:\r\n?|\n))+/, "").trimEnd())
      .pipe(z.string().min(1).max(1500)),
  })
  .strict();

const packSchema = z
  .object({
    id: z.string().regex(RULE_PACK_ID).optional(),
    title: visibleText.max(100),
    description: z.string().trim().max(1000).optional(),
    rules: z.array(ruleSchema).min(1).max(60),
  })
  .strict();

export class RulePackError extends Error {
  override name = "RulePackError";
  /** Each problem on its own, for lists that cut long items. Defaults to the message. */
  readonly issues: readonly string[];

  constructor(message: string, issues?: readonly string[]) {
    super(message);
    this.issues = issues ?? [message];
  }
}

/** An id that names no built-in or private pack: the repo's config is wrong. */
class UnknownRulePackError extends RulePackError {
  override name = "UnknownRulePackError";
}

/** Splits `---` front matter from the body. */
function splitFrontMatter(text: string): { front: string; body: string } | undefined {
  // Only CR and CRLF, which YAML also reads as line breaks. NEL and the Unicode separators are
  // plain characters to YAML, so they're handled where text is rendered (see `lines`).
  const normalised = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)([\s\S]*)$/.exec(normalised);
  return match === null ? undefined : { front: match[1] ?? "", body: (match[2] ?? "").trim() };
}

/** Everything a markdown reader may take as a line break, including ones a YAML escape makes. */
const LINE_BREAK = /\r\n?|\n|[\u0085\u2028\u2029]/;

/** Indents every line, so an example renders as a code block whatever it contains. */
function indent(text: string, by: string): string {
  return text
    .split(LINE_BREAK)
    .map((line) => (line === "" ? "" : `${by}${line}`))
    .join("\n");
}

/** Collapses whitespace and line breaks of every kind, so a field stays on its one line. */
function oneLine(text: string): string {
  return text.replace(/[\s\u0085]+/g, " ").trim();
}

/**
 * Whitespace and invisible characters (default-ignorable code points and format characters:
 * zero-width spaces and joiners, bidi marks, tag characters, variation selectors and the like)
 * at the start of a text. Removed there only, where they could hide what a line starts with;
 * inside a word they're kept, as some scripts and emoji need them.
 */
const LEADING_INVISIBLE = /^[\s\u0085\p{Default_Ignorable_Code_Point}\p{Cf}]+/u;

/** Text with its leading whitespace and invisible characters removed. */
function visibleStart(text: string): string {
  return text.replace(LEADING_INVISIBLE, "");
}

/** A character that can start a markdown block (heading, quote, list, fence, rule, HTML). */
const BLOCK_START = /^[#>*+\-=_`~<|]/;

/** An ordered-list marker: digits, then `.` or `)` and a space. Escaped after the digits. */
const ORDERED_START = /^(\d{1,9})([.)])(?=\s|$)/;

/**
 * Turns pack text into plain paragraphs: each paragraph on one line, and a character that
 * would start a markdown block escaped. Pack text is guidance, never structure, so a heading,
 * fence, list or quote in it can't change the prompt's sections, whoever wrote the pack.
 */
function plainParagraphs(text: string): string {
  return text
    .split(LINE_BREAK)
    .join("\n")
    .split(/\n[ \t]*\n/)
    .map((paragraph) => visibleStart(oneLine(paragraph)))
    .filter((paragraph) => paragraph !== "")
    .map((paragraph) =>
      paragraph.replace(BLOCK_START, (char) => `\\${char}`).replace(ORDERED_START, "$1\\$2"),
    )
    .join("\n\n");
}

/**
 * Renders a pack for the prompt, at its final levels: the title under `### `, each category
 * under `#### `, so the pack nests under the prompt's `## Rule pack` sections. The headings are
 * the only structure: the description and body become plain paragraphs, rules stay on one
 * line, and examples are indented as code.
 */
function renderPack(
  title: string,
  description: string | undefined,
  body: string,
  rules: readonly PackRule[],
): string {
  const byCategory = new Map<string, PackRule[]>();
  for (const rule of rules) {
    const group = byCategory.get(rule.category);
    if (group === undefined) byCategory.set(rule.category, [rule]);
    else group.push(rule);
  }
  const sections = [...byCategory].map(([category, group]) =>
    [
      `#### ${category}`,
      ...group.map(
        (rule) =>
          `- ${rule.id} (default severity: ${rule.severity}): ${visibleStart(oneLine(rule.rule))}\n  Example:\n\n${indent(rule.example, "      ")}`,
      ),
    ].join("\n\n"),
  );
  return [
    `### ${visibleStart(oneLine(title))}`,
    plainParagraphs(description ?? ""),
    plainParagraphs(body),
    ...sections,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

/** A pack file, parsed and checked but not yet rendered. */
interface ParsedPack {
  title: string;
  description: string | undefined;
  body: string;
  rules: PackRule[];
}

function parsePackFile(
  text: string,
  name: string,
  source: RulePackSource,
  warnings?: string[],
): ParsedPack {
  const parts = splitFrontMatter(text);
  if (parts === undefined) {
    throw new RulePackError(`Rule pack ${name} has no front matter (a --- block at the top).`);
  }
  let data: unknown;
  try {
    // Nothing is printed: errors are thrown and warnings go to the caller's log.
    const doc = parseDocument(parts.front, { logLevel: "error" });
    const [first] = doc.errors;
    if (first !== undefined) throw first;
    for (const warning of doc.warnings) {
      warnings?.push(`Rule pack ${name}: ${reasonOf(warning)}`);
    }
    // Aliases are capped so a small file can't expand into a huge one.
    data = doc.toJS({ maxAliasCount: 20 });
  } catch (error) {
    throw new RulePackError(
      `Rule pack ${name}: its front matter isn't valid YAML (${reasonOf(error)}).`,
    );
  }
  const parsed = packSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new RulePackError(
      `Rule pack ${name} is invalid: ${issues.join("; ")}.`,
      issues.map((issue) => `Rule pack ${name} is invalid: ${issue}.`),
    );
  }
  const pack = parsed.data;
  if (source !== "repo" && pack.id !== name) {
    throw new RulePackError(`Rule pack ${name}: its front matter id must be "${name}".`);
  }
  const seen = new Set<string>();
  for (const rule of pack.rules) {
    if (seen.has(rule.id)) throw new RulePackError(`Rule pack ${name} has rule ${rule.id} twice.`);
    seen.add(rule.id);
  }
  return { title: pack.title, description: pack.description, body: parts.body, rules: pack.rules };
}

function toPack(parsed: ParsedPack, id: string, source: RulePackSource): RulePack {
  return {
    id,
    title: parsed.title,
    source,
    rules: parsed.rules,
    text: renderPack(parsed.title, parsed.description, parsed.body, parsed.rules),
  };
}

/**
 * Parses and checks one pack file's format. `name` is what the pack is called in messages and
 * its id; for built-in and private packs, the id its front matter must have. A repo pack's
 * rules are checked against the trusted packs by `selectRulePacks`, which has them.
 */
export function parseRulePack(
  text: string,
  name: string,
  source: RulePackSource,
  warnings?: string[],
): RulePack {
  return toPack(parsePackFile(text, name, source, warnings), name, source);
}

/**
 * The repo rules that break the floors, with the reason for each: a rule in a category that
 * neither the trusted packs use nor is protected, or one softer than its category's floor.
 * Floors are per category: they can't tell what a rule is about, so a repo rule that restates
 * a trusted one in another category is left to the prompt, which says the trusted rule wins.
 */
function softRules(
  rules: readonly PackRule[],
  floors: ReadonlyMap<string, number>,
  shown: readonly string[],
): { rule: PackRule; reason: string }[] {
  return rules.flatMap((rule) => {
    const floor = floors.get(rule.category);
    if (floor === undefined) {
      return [
        {
          rule,
          reason: `rule ${rule.id} is in ${rule.category}, which isn't a category of the packs in use (such as ${shown.join(", ")})`,
        },
      ];
    }
    if (severityRank(rule.severity) <= floor) return [];
    return [
      {
        rule,
        reason: `rule ${rule.id} is ${rule.severity}, but a repo rule in ${rule.category} can't be softer than ${SEVERITIES[floor]}`,
      },
    ];
  });
}

/**
 * The least severe a repo pack's rule may be, per category: blocking in a protected category,
 * and elsewhere the least severe the trusted packs already use for that category. A repo pack
 * can add rules and make them stricter, but can't add a softer rule next to a built-in one, or
 * use a category the trusted packs don't.
 */
function severityFloors(trusted: readonly RulePack[]): Map<string, number> {
  const floors = new Map<string, number>();
  for (const pack of trusted) {
    for (const rule of pack.rules) {
      const rank = severityRank(rule.severity);
      floors.set(rule.category, Math.max(floors.get(rule.category) ?? 0, rank));
    }
  }
  for (const category of PROTECTED_CATEGORIES) floors.set(category, severityRank("blocking"));
  return floors;
}

async function idsIn(dir: URL): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .filter((id) => RULE_PACK_ID.test(id))
    .sort();
}

/** Where built-in and private packs are read from. Tests point these at fixtures. */
export interface RulePackDirs {
  builtin: URL;
  private: URL;
}

const DEFAULT_DIRS: RulePackDirs = { builtin: RULE_PACK_DIR, private: PRIVATE_RULE_PACK_DIR };

/** The ids in each folder. A built-in id wins over a private one with the same name. */
interface PackIndex {
  dirs: RulePackDirs;
  builtin: string[];
  private: string[];
}

async function indexPacks(dirs: RulePackDirs): Promise<PackIndex> {
  const [builtin, priv] = await Promise.all([idsIn(dirs.builtin), idsIn(dirs.private)]);
  return { dirs, builtin, private: priv };
}

function available(index: PackIndex): string[] {
  return [...new Set([...index.builtin, ...index.private])].sort();
}

async function loadIndexed(id: string, index: PackIndex, warnings?: string[]): Promise<RulePack> {
  // A built-in id wins over a private one.
  const source = (["builtin", "private"] as const).find(
    (where) => RULE_PACK_ID.test(id) && index[where].includes(id),
  );
  if (source !== undefined) {
    let text: string;
    try {
      text = await readFile(new URL(`${id}.md`, index.dirs[source]), "utf8");
    } catch (error) {
      throw new RulePackError(`Rule pack ${id} couldn't be read: ${reasonOf(error)}`);
    }
    return parseRulePack(text, id, source, warnings);
  }
  // Only the built-in ids are listed: the deployment's private pack names stay private.
  throw new UnknownRulePackError(
    `Unknown rule pack "${id}". The built-in packs are: ${index.builtin.join(", ")}.`,
  );
}

/** Ids of the built-in and private packs, sorted. */
export async function availableRulePacks(dirs: RulePackDirs = DEFAULT_DIRS): Promise<string[]> {
  return available(await indexPacks(dirs));
}

/** Loads one built-in or private pack by id. Throws a RulePackError for a bad or unknown id. */
export async function loadRulePack(
  id: string,
  dirs: RulePackDirs = DEFAULT_DIRS,
): Promise<RulePack> {
  return loadIndexed(id, await indexPacks(dirs));
}

/** Loads built-in or private packs in the order given, once each. Throws on the first bad one. */
export async function loadRulePacks(
  ids: readonly string[],
  dirs: RulePackDirs = DEFAULT_DIRS,
): Promise<RulePack[]> {
  const index = await indexPacks(dirs);
  return Promise.all([...new Set(ids)].map((id) => loadIndexed(id, index)));
}

export interface SelectRulePacksOptions {
  /** The reviewed repo, and the base commit its repo packs are read from. */
  repo?: Pick<Repo, "git" | "readBlobs">;
  baseSha?: string;
  dirs?: RulePackDirs;
}

export interface SelectedRulePacks {
  packs: RulePack[];
  /**
   * Entries, or rules, from the repo's config that couldn't be used, and why. Meant for the
   * repo's owners, so they never name private packs. The review goes on without them.
   */
  problems: string[];
  /** Problems with the deployment's own packs, for the operator's log only. */
  warnings: string[];
}

/** A path directly in the repo's `rules` folder. */
const RULES_CHILD = /^rules\/[^/]+$/;
/** A file name a pack id allows. */
const RULES_PACK_PATH = /^rules\/[a-z0-9][a-z0-9-]*\.md$/;
/** Files read at most, so a `rules` folder full of packs can't make the review fetch them all. */
const MAX_REPO_PACK_READS = 2 * REPO_RULE_PACK_LIMITS.maxFiles;

/** A short reason for the operator's log. Git errors never carry the token. */
function reasonOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}

/**
 * Reads blobs in one batch. If that fails (a huge file, a failed fetch), one at a time, so only
 * the file at fault is missing from the result. Failures are logged, not thrown.
 */
async function readBatch(
  repo: Pick<Repo, "readBlobs">,
  batch: readonly { path: string; blob: string }[],
  warnings: string[],
): Promise<Map<string, Buffer>> {
  try {
    return await repo.readBlobs(batch.map((entry) => entry.blob));
  } catch (error) {
    if (batch.length === 1) {
      warnings.push(`Reading ./${batch[0]?.path ?? ""} failed: ${reasonOf(error)}`);
      return new Map();
    }
    warnings.push(`Reading repo rule packs together failed, so one at a time: ${reasonOf(error)}`);
  }
  const blobs = new Map<string, Buffer>();
  for (const entry of batch) {
    try {
      const one = (await repo.readBlobs([entry.blob])).get(entry.blob);
      if (one !== undefined) blobs.set(entry.blob, one);
    } catch (error) {
      warnings.push(`Reading ./${entry.path} failed: ${reasonOf(error)}`);
    }
  }
  return blobs;
}

/**
 * Reads the repo packs `wanted` names (paths, or `rules/*.md`) at `sha`, within the limits, and
 * hands each to `accept`, which returns whether the pack is used (and so takes a slot).
 * Only files named like a pack are fetched; the listing has no sizes, which would make a
 * partial clone fetch every blob in the folder. A file over the per-file limit is left out
 * whole and doesn't count towards the total.
 */
async function readRepoPacks(
  repo: Pick<Repo, "git" | "readBlobs">,
  sha: string,
  wanted: ReadonlySet<string>,
  problems: string[],
  warnings: string[],
  accept: (path: string, text: string) => boolean,
): Promise<void> {
  let listing: string;
  try {
    listing = await repo.git(["ls-tree", "-z", sha, "--", "rules/"]);
  } catch (error) {
    warnings.push(`Listing rules/ at the base commit failed: ${reasonOf(error)}`);
    problems.push("Repo rule packs couldn't be read from the base branch, so they were left out.");
    return;
  }
  const all = wanted.has("rules/*.md");
  const entries: { path: string; blob: string }[] = [];
  let globbed = 0;
  for (const line of listing.split("\0")) {
    const [, , blob, path] = REGULAR_FILE.exec(line) ?? [];
    if (blob === undefined || path === undefined || !RULES_CHILD.test(path)) continue;
    const readme = /^rules\/readme\.md$/i.test(path);
    if (RULES_PACK_PATH.test(path)) {
      // The glob skips a README; naming one explicitly reads it.
      if (wanted.has(path) || (all && !readme)) entries.push({ path, blob });
      if (all && !readme) globbed += 1;
    } else if (all && !readme && /\.md$/i.test(path)) {
      globbed += 1;
      problems.push(
        `./${path} was left out: name repo rule packs with lowercase letters, digits and hyphens, ending in .md.`,
      );
    }
  }
  // Packs named in the config first, so the read and file caps can't push them out.
  entries.sort(
    (a, b) =>
      Number(!wanted.has(a.path)) - Number(!wanted.has(b.path)) || byCodeUnit(a.path, b.path),
  );
  if (all && globbed === 0) {
    problems.push("./rules/*.md matched no rule packs: the base branch has none in rules/.");
  }
  for (const path of wanted) {
    if (path !== "rules/*.md" && !entries.some((entry) => entry.path === path)) {
      problems.push(`./${path} isn't in the base branch, or isn't a regular file.`);
    }
  }

  const { maxBytes, maxFiles, maxTotalBytes } = REPO_RULE_PACK_LIMITS;
  let chosen = 0;
  let total = 0;
  let next = 0;
  // At most two reads: first as many files as can be used, so a folder of valid packs is one
  // read; then, if some were rejected, twice as many as the slots left (within the read cap).
  for (let round = 0; round < 2; round += 1) {
    if (next >= entries.length || chosen >= maxFiles || next >= MAX_REPO_PACK_READS) break;
    const size = round === 0 ? maxFiles : 2 * (maxFiles - chosen);
    const batch = entries.slice(next, Math.min(next + size, MAX_REPO_PACK_READS));
    next += batch.length;
    const blobs = await readBatch(repo, batch, warnings);
    for (const entry of batch) {
      const content = blobs.get(entry.blob);
      if (chosen >= maxFiles) {
        problems.push(
          `./${entry.path} was left out: repo rule packs are limited to ${maxFiles} files.`,
        );
      } else if (content === undefined) {
        problems.push(`./${entry.path} couldn't be read, so it was left out.`);
      } else if (content.length > maxBytes) {
        problems.push(
          `./${entry.path} was left out: a repo rule pack can be at most ${maxBytes / 1024} KiB.`,
        );
      } else if (total + content.length > maxTotalBytes) {
        problems.push(
          `./${entry.path} was left out: repo rule packs are limited to ${maxTotalBytes / 1024} KiB in all.`,
        );
      } else {
        // Only a pack that's used takes a slot, so broken files can't crowd out valid ones.
        const text = content.toString("utf8");
        if (accept(entry.path, text)) {
          chosen += 1;
          total += content.length;
        }
      }
    }
  }
  for (const entry of entries.slice(next)) {
    problems.push(
      chosen >= maxFiles
        ? `./${entry.path} was left out: repo rule packs are limited to ${maxFiles} files.`
        : `./${entry.path} was left out: only the first ${next} pack files in rules/ were read.`,
    );
  }
}

/**
 * The packs for one review, from the `rulepacks` list in the base branch's `.lgtmoose.yaml`:
 * the mandatory packs first, then built-in and private packs by id, then repo packs. A bad
 * entry never fails the review: it's left out and reported in `problems`, and so is a repo
 * rule softer than the trusted packs allow (see `severityFloors`). Only a mandatory pack that
 * can't be loaded throws, as the review would otherwise run without its rules.
 */
export async function selectRulePacks(
  entries: readonly string[],
  options: SelectRulePacksOptions = {},
): Promise<SelectedRulePacks> {
  const index = await indexPacks(options.dirs ?? DEFAULT_DIRS);
  const problems: string[] = [];
  const warnings: string[] = [];
  const named: string[] = [...MANDATORY_RULE_PACKS];
  const repoPaths = new Set<string>();
  for (const entry of entries) {
    if (entry.startsWith("./")) {
      const match = REPO_PACK_ENTRY.exec(entry);
      if (match === null) {
        problems.push(`"${entry}" isn't a repo rule pack: use ./rules/<name>.md or ./rules/*.md.`);
      } else {
        repoPaths.add(`rules/${match[1]}.md`);
      }
    } else if (entry.includes("/") || entry.endsWith(".md")) {
      problems.push(`"${entry}" isn't a repo rule pack: use ./rules/<name>.md or ./rules/*.md.`);
    } else if (!named.includes(entry)) {
      named.push(entry);
    }
  }

  for (const id of named.filter((id) => index.builtin.includes(id) && index.private.includes(id))) {
    warnings.push(
      `The private rule pack "${id}" has a built-in pack's id, so the built-in one is used.`,
    );
  }
  // Loaded together; problems are reported in the list's order, not the order loads finish.
  const loaded = await Promise.all(
    named.map((id) =>
      loadIndexed(id, index, warnings).catch((error: unknown) => {
        if (error instanceof RulePackError) return error;
        throw error;
      }),
    ),
  );
  const packs: RulePack[] = [];
  for (const [i, result] of loaded.entries()) {
    if (!(result instanceof RulePackError)) packs.push(result);
    else if (i < MANDATORY_RULE_PACKS.length) {
      // Reviewing without them would drop the always-on rules and the floors they set, so
      // this is the one failure that stops the review.
      throw new RulePackError(`A mandatory rule pack couldn't be loaded. ${result.message}`);
    } else if (result instanceof UnknownRulePackError) problems.push(result.message);
    else {
      // A broken built-in or private pack is the deployment's to fix, and its details stay in
      // the log. The repo only learns that a pack it asked for couldn't be used.
      warnings.push(result.message);
      problems.push(`Rule pack "${named[i]}" couldn't be loaded; ask whoever runs LGTMoose.`);
    }
  }

  if (repoPaths.size > 0) {
    if (options.repo === undefined || options.baseSha === undefined) {
      problems.push("Repo rule packs need the repository; they were left out.");
      return { packs, problems, warnings };
    }
    // Floors come from the built-in packs in use, so a category only a private pack uses gets
    // the same answer as one no pack uses, and the repo can't learn it exists.
    const floors = severityFloors(packs.filter((loaded) => loaded.source === "builtin"));
    const shown = [...floors.keys()].sort();
    // Repo rule ids can't match any built-in rule (selected or not), a selected private rule,
    // or a rule in another repo pack.
    const unselected = await Promise.all(
      index.builtin
        .filter((id) => !packs.some((loaded) => loaded.id === id))
        .map((id) => loadIndexed(id, index).catch(() => undefined)),
    );
    const takenIds = new Set(
      [...packs, ...unselected.filter((loaded) => loaded !== undefined)].flatMap((loaded) =>
        loaded.rules.map((rule) => rule.id),
      ),
    );
    const accept = (path: string, text: string): boolean => {
      const name = `./${path}`;
      let parsed: ParsedPack;
      try {
        parsed = parsePackFile(text, name, "repo", warnings);
      } catch (error) {
        if (!(error instanceof RulePackError)) throw error;
        problems.push(...error.issues);
        return false;
      }
      // A repo rule can't reuse another rule's id, so it can't pose as a softer version of it.
      const soft = [
        ...parsed.rules
          .filter((rule) => takenIds.has(rule.id))
          .map((rule) => ({ rule, reason: `rule ${rule.id} has the id of another pack's rule` })),
        ...softRules(parsed.rules, floors, shown),
      ];
      problems.push(...soft.map((entry) => `${name}: ${entry.reason}, so that rule was left out.`));
      const rules = parsed.rules.filter((rule) => !soft.some((entry) => entry.rule === rule));
      if (rules.length === 0) return false;
      for (const rule of rules) takenIds.add(rule.id);
      packs.push(toPack({ ...parsed, rules }, name, "repo"));
      return true;
    };
    await readRepoPacks(options.repo, options.baseSha, repoPaths, problems, warnings, accept);
  }
  return { packs, problems, warnings };
}
