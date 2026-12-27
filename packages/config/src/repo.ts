import {
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  parse as parseYaml,
  parseDocument,
  YAMLParseError,
} from "yaml";
import { z } from "zod";
import { repoBudgetsSchema } from "./budgets.js";
import { BOT_LOGIN } from "./contributors.js";
import { FULL_BEFORE_APPROVAL, GITHUB_LOGIN } from "./deploy.js";
import { ConfigError, formatPath } from "./errors.js";
import {
  VERIFY_APPS_PER_APP_KEYS,
  verifyAppsBlockSchema,
  verifyAppsTopLevelIssue,
  verifyRunsBlockSchema,
  verifyRunsRepoSchema,
  type VerifyRunsBlock,
} from "./verify-runs.js";

/**
 * A named check's id (NIC-1241): what `@lgtmoose override` cites, and what the model copies
 * back. Lowercase, so two spellings of one name can't both be configured.
 */
export const CHECK_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** How many named checks one repository may configure, and how long each part may be. */
export const NAMED_CHECK_LIMITS = {
  checks: 20,
  name: 40,
  instruction: 2000,
} as const;

/** `off` isn't run. `warning` holds approval. `error` blocks the merge. */
export const CHECK_MODES = ["off", "warning", "error"] as const;

export type CheckMode = (typeof CHECK_MODES)[number];

const namedCheckSchema = z
  .object({
    name: z
      .string()
      .regex(CHECK_NAME, "check names are lowercase words, like migration-rollback")
      .describe("The check's name: lowercase, cited by @lgtmoose override."),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(NAMED_CHECK_LIMITS.instruction)
      .describe(
        "The question the check asks about the whole pull request, such as whether a migration has a rollback.",
      ),
    mode: z
      .enum(CHECK_MODES)
      .describe(
        "off: don't run it. warning: a failure is a should-fix. error: a failure blocks the merge. Inconclusive is never a pass.",
      ),
  })
  .strict();

export const DEFAULT_CONVENTIONS = [
  "CLAUDE.md",
  "AGENTS.md",
  "REVIEW.md",
  ".github/copilot-instructions.md",
  ".cursor/rules/*.mdc",
  ".claude/rules/**/*.md",
  ".github/instructions/**/*.instructions.md",
] as const;

const glob = z.string().min(1, "globs can't be empty");

/**
 * A glob for branch names, matched in processes that serve several tenants. `path.matchesGlob`
 * backtracks: each `*` multiplies its time by up to the branch's length, and braces and extglobs
 * do too, so there are at most two and none.
 */
const branchGlob = z
  .string()
  .min(1, "globs can't be empty")
  .max(100, "a branch glob is at most 100 characters")
  .regex(
    /^[^*{}()]*(?:\*[^*{}()]*){0,2}$/,
    "a branch glob takes at most two * (** counts as two) and no braces or parentheses",
  );

/**
 * When a PR is reviewed (`review.trigger`, NIC-1077): on every push (`auto`), only while it
 * carries the trigger label (`label`), or only on `@lgtmoose review` (`command`).
 */
export const REVIEW_TRIGGERS = ["auto", "label", "command"] as const;
export type ReviewTrigger = (typeof REVIEW_TRIGGERS)[number];

/** The label that starts a review with `review.trigger: label`, unless the config names another. */
export const DEFAULT_TRIGGER_LABEL = "lgtmoose:review";

/**
 * `decline` (NIC-1203): who may decline a blocking finding on a pull request they wrote. See the
 * field's comment in `repoConfigSchema`.
 */
const declineSchema = z
  .object({
    blocking_by: z
      .array(z.string().regex(GITHUB_LOGIN, "decline.blocking_by holds GitHub logins"))
      .max(20)
      .default([])
      .transform((logins) => [...new Set(logins.map((login) => login.toLowerCase()))])
      .describe(
        "GitHub logins that may decline a blocking finding on their own pull request. Read at the tip of the default branch, and only for pull requests based on it. Protected categories (authz, tenant_scoping, money, secrets) and prompt_injection findings still need someone else.",
      ),
  })
  .strict();

export const repoConfigSchema = z
  .object({
    rulepacks: z
      .array(z.string().min(1))
      .default(["generic"])
      .describe(
        "Rule packs to review with: built-in or private pack ids, and ./rules/<name>.md or ./rules/*.md from this repository. generic and security are always on.",
      ),
    conventions: z
      .array(glob)
      .default([...DEFAULT_CONVENTIONS])
      .describe(
        "Files of team conventions the reviewer reads, as globs. A REVIEW.md at the root is read first and files in .claude/rules/ and .github/instructions/ last, so the limits on convention files cut those before the others. When more than 20 files match, the root AGENTS.md, CLAUDE.md and .github/copilot-instructions.md are read right after REVIEW.md. With the default list, reviews also read REVIEW.md, AGENTS.md and CLAUDE.md in the directories above the changed files; set any other list and only its globs are read. A file whose front matter names globs (globs, paths or applyTo) goes only to the batches with a matching file.",
      ),
    /** Risk tiers, most important first. Keys are tier numbers 1–7; tests always go last. */
    tiers: z
      .record(z.string().regex(/^[1-7]$/, "tier keys are numbers 1 to 7"), z.array(glob))
      .default({})
      .describe(
        "Risk tiers, most important first: keys 1 to 7, each a list of globs. Files are reviewed in tier order; tests go last.",
      ),
    /**
     * Globs for files never to review, on top of the planner's defaults (lockfiles, build
     * output, vendored, generated and minified files, binaries). They win over `include`.
     */
    skip: z
      .array(glob)
      .default([])
      .describe(
        "Globs never to review, on top of the defaults (lockfiles, build output, vendored, generated and binary files). Generated files are found by name, by a generated header (in the base and the head), by linguist-generated in the base commit's .gitattributes, and as a file a script in a package.json of the base commit writes (--output, --outfile, --out-file, or -o for curl, wget, openapi-typescript, protoc, compilers and quicktype). A folder a script writes into isn't skipped that way: list it here, or mark it linguist-generated. They win over include.",
      ),
    /**
     * Globs for files to review even though a default skip matches them, such as real source in
     * `build/` or a hand-written `*.generated.ts`. `skip` globs still win, and binaries are
     * always skipped. An included lockfile is reviewed as text, without lockfile notes.
     */
    include: z
      .array(glob)
      .default([])
      .describe(
        "Globs to review even though a default skip matches them. skip still wins, and binaries are always skipped.",
      ),
    /**
     * Extra package hosts to trust in lockfiles, such as a private registry, on top of the
     * public ones, or one GitHub owner or repository (NIC-2272). Packages resolved from them
     * aren't flagged in the review summary, and don't hold approval.
     */
    registries: z
      .array(
        z
          .string()
          .regex(
            /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+((?<=^github\.com)\/[a-z0-9-]+(\/[a-z0-9._-]+(?<!\.git))?)?$/,
            "registries are lowercase host names, or a GitHub owner or repository such as github.com/acme or github.com/acme/tool",
          ),
      )
      .default([])
      .describe(
        "Extra package sources to trust in lockfiles: the review summary doesn't flag a package for coming from them, and it doesn't hold approval. A host name, such as a private registry's, trusts every package from that host, so github.com trusts every repository there. An entry with a path trusts what GitHub serves for that owner or repository, such as its release and archive downloads, which can include commits from forks' pull requests: github.com/acme covers one GitHub owner's repositories, and github.com/acme/tool covers one repository. Some git dependencies still need the whole host.",
      ),
    gate: z
      .object({
        check_run: z
          .enum(["required", "optional", "off"])
          .default("required")
          .describe(
            "The LGTMoose check run, in progress while a review runs. required: it fails on open blocking findings. optional: failing and held results are posted as neutral. off: no check run.",
          ),
        // NIC-2364. No default is filled in: a large PR's earlier full review counts only while the
        // whole config reads as it did then (`earlierFullReview`), so a new key with a default
        // would ask each one for another full review after an upgrade.
        fail_on: z
          .enum(["blocking", "should_fix"])
          .optional()
          .describe(
            "Which open findings fail the check. blocking (the default): only blocking ones; an open should-fix finding holds approval, but its check is neutral, which passes a required check. should_fix: an open should-fix finding, LGTMoose's own or one it counts from another reviewer, is decided as a blocking one is: the review requests changes, the changes label is set and the check fails (neutral with check_run: optional). Its severity and who may decline it don't change. A missing ticket requirement and a failed warning check still only hold approval, and a verify run's findings count only when it ran with verify.blocking: true.",
          ),
        approve: z
          .boolean()
          .default(true)
          .describe("false: a clean review posts COMMENT instead of APPROVE."),
        nit_cap: z
          .number()
          .int()
          .min(0)
          .max(100)
          .default(10)
          .describe("Most nits posted in one review. The rest are counted in the summary."),
        nits: z
          .enum(["inline", "collapsed"])
          .default("inline")
          .describe(
            "How a review posts its nits, up to nit_cap. inline: as inline comments, like other findings. collapsed: in one collapsed block in the review body, with no thread to reply in.",
          ),
        // NIC-1983: see packages/pipeline/src/human-approval.ts.
        human_approval: z
          .object({
            paths: z
              .array(glob)
              .optional()
              .describe(
                "Globs, from the repository's root (infra/**, not /infra/**). A PR that changes a file matching one needs a person's approval. Every file the PR changes counts, also ones the review skips, such as lockfiles; a renamed file matches on its old or new path.",
              ),
            over_lines: z
              .number()
              .int()
              .min(1)
              .max(1_000_000)
              .optional()
              .describe(
                "A PR that changes more lines than this needs a person's approval: additions plus deletions over the whole PR, as GitHub counts them, lockfiles and generated files included.",
              ),
          })
          .strict()
          .optional()
          .describe(
            "PRs that LGTMoose never approves itself. When either key matches, a clean review posts COMMENT with the pending label, a neutral check, and says that a person needs to approve. The check doesn't hold the merge: the branch's required approvals do. Unset: off.",
          ),
      })
      .strict()
      .prefault({})
      .describe("How a review's decision is posted."),
    /**
     * The prompt-injection detector. `allow`: globs for files whose added lines aren't scanned,
     * such as tests and docs about prompt injection. Their contents still reach the reviewer, so
     * keep the globs narrow. The PR's title, body and comments are always scanned.
     */
    injection: z
      .object({
        allow: z
          .array(glob)
          .default([])
          .describe(
            "Globs whose added lines the prompt-injection detector doesn't scan, such as its own tests. Keep them narrow.",
          ),
      })
      .strict()
      .prefault({})
      .describe("The prompt-injection detector."),
    /**
     * The credential detector. `allow`: globs for files whose added lines aren't scanned, such as
     * test fixtures and docs that show a made-up key.
     */
    secrets: z
      .object({
        allow: z
          .array(glob)
          .default([])
          .describe(
            "Globs whose added lines the credential detector doesn't scan, such as test fixtures and docs with made-up keys. It stops new findings only: one already posted still has to be resolved or declined. Keep them narrow.",
          ),
      })
      .strict()
      .prefault({})
      .describe("The credential detector. Never put a secret here."),
    review: z
      .object({
        trigger: z
          .enum(REVIEW_TRIGGERS)
          .default("auto")
          .describe(
            "When a PR is reviewed. auto: when it's opened, marked ready or pushed to. label: only while it carries review.label. command: only on @lgtmoose review.",
          ),
        on_push: z
          .enum(["auto", "manual"])
          .default("auto")
          .describe(
            "After a PR's first review. auto: each push is reviewed again. manual: only the label (being added again) or @lgtmoose review reviews it again, not a push, marking it ready for review or reopening it.",
          ),
        label: z
          .string()
          .min(1)
          .max(50)
          .default(DEFAULT_TRIGGER_LABEL)
          .describe("The label that starts a review with trigger: label."),
        label_once: z
          .boolean()
          .default(false)
          .describe(
            "With trigger: label, remove the label when its review starts, so the author adds it again for the next round.",
          ),
        trusted_bots: z
          .array(z.string().regex(BOT_LOGIN, "trusted_bots are bot logins, like claude[bot]"))
          .max(20)
          .default([])
          .describe(
            "Bot logins, such as claude[bot], whose review.label or @lgtmoose review starts a review. They can do nothing else.",
          ),
        // Optional, not `[]` by default, so the config's hash stays the same without it
        // (`configSha256` in apps/control/src/full-before-approval.ts).
        skip_target_branches: z
          .array(branchGlob)
          .max(20)
          .optional()
          .describe(
            "Target branches, as globs such as [staging, release/*], whose pull requests start no automatic review: into them, only @lgtmoose review or full review starts one, as with trigger: command. For promotion PRs, whose changes were reviewed on the way in. The check waits; it never passes on its own. Read from the target branch, like the rest of this file, so each branch listed needs the setting too. At most 20 globs of up to 100 characters, each with at most two * (** counts as two) and no braces or parentheses.",
          ),
        wait_for_checks: z
          .union([
            z.enum(["off", "required"]),
            z
              .array(z.string().trim().min(1).max(100))
              .min(1)
              .max(30)
              .refine(
                (names) => !names.some((name) => name.toLowerCase() === "lgtmoose"),
                "wait_for_checks can't name LGTMoose's own check",
              ),
          ])
          .default("off")
          .describe(
            "Wait for CI before a review starts. off: don't wait. required: the base branch's required status checks. A list: the check runs or commit statuses with these names. LGTMoose's own check is never waited for.",
          ),
        wait_timeout_minutes: z
          .number()
          .int()
          .min(5)
          .max(1440)
          .default(60)
          .describe(
            "With wait_for_checks: how long to wait for checks that haven't finished before reviewing anyway. A failed check holds the review until it passes; this doesn't.",
          ),
        auto_pause_after: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(
            "After this many finished automatic reviews of a pull request, a later push, marking it ready for review or reopening it waits. A review a newer push stopped doesn't count, nor does a run that only answers a reply or an explain. Unset never pauses. @lgtmoose review, full review and resume start the count over.",
          ),
        // NIC-1643: see apps/control/src/full-before-approval.ts.
        full_before_approval_lines: z
          .number()
          .int()
          .min(0)
          .max(1_000_000)
          .default(400)
          .describe(
            "A PR that changes at least this many lines (additions plus deletions, as GitHub counts them) is large: it is approved only after a full review of its head (its first review, a full review, or a push's review that became a full one, also when a later review of that head finished it), or of an earlier commit while the PR's change is the same. A run that would otherwise approve it comments instead and says to comment @lgtmoose full review. 0 turns this off.",
          ),
        // NIC-2610: see apps/control/src/read-since-full.ts. Optional, like `skip_target_branches`:
        // unset, the deployment's default applies. Its text is in no prompt (`describeUsedSettings`).
        full_before_approval: z
          .enum(FULL_BEFORE_APPROVAL)
          .optional()
          .describe(
            "When a large PR needs a full review before it's approved. always: at every head whose change isn't the one a full review read. after_large_changes: an earlier full review also counts when little changed since and a text search finds no file of the PR that uses it and wasn't read since. never: no wait, as with full_before_approval_lines: 0, which wins over this setting. Unset: the deployment's fullBeforeApproval, always by default. Remove this key before going back to a version without it, which refuses the whole file.",
          ),
        // NIC-1657: see packages/pipeline/src/related-code.ts.
        related_code: z
          .boolean()
          .default(true)
          .describe(
            "On an incremental review, also re-read, in the files read in full, the functions that the changed lines call or that call the changed functions, found by name. At most 20 functions and 400 lines a run. false: only the changed lines, as before.",
          ),
      })
      .strict()
      .prefault({})
      .describe(
        "When reviews run: on every push, or only when a label, a command or a trusted agent says the PR is ready.",
      ),
    /**
     * Who may decline a blocking finding on a pull request they wrote (NIC-1203). By default the
     * pull request's author can't: a finding that holds the merge needs someone else with write
     * access. On a repository with one maintainer there's nobody else, so it can name logins
     * here. Unlike the rest of this file, it's read live at the tip of the default branch each
     * time it's checked, and applies only to pull requests based on that branch, so a PR can't
     * add its own author. A protected category (authz, tenant_scoping, money, secrets) or a
     * prompt_injection finding still needs someone other than the author, and declining still
     * needs write access. Stored lowercased.
     */
    // Validated on its own too (`parseDeclineList`): an invalid list here never fails the
    // review; it's empty, and declining says the config is invalid.
    decline: declineSchema
      .prefault({})
      .catch({ blocking_by: [] })
      .describe("Who may decline findings that hold the merge."),
    /**
     * Pass/fail questions about the whole pull request (NIC-1241). Read from the base branch,
     * like the rest of this file, so a pull request can't change the questions it's judged on.
     * `off` checks aren't run. At most `NAMED_CHECK_LIMITS.checks`.
     */
    checks: z
      .array(namedCheckSchema)
      .max(NAMED_CHECK_LIMITS.checks)
      .default([])
      .refine(
        (checks) => new Set(checks.map((check) => check.name)).size === checks.length,
        "check names are unique",
      )
      .describe(
        "Pass/fail questions about the whole pull request. Each has a name, an instruction and a mode: off, warning or error. Read from the base branch. At most 20. An error that fails or is inconclusive blocks the merge; a warning that fails or is inconclusive is a should-fix. Inconclusive is never a pass.",
      ),
    labels: z
      .object({
        pending: z
          .string()
          .min(1)
          .default("Ready for Review")
          .describe(
            "Set when no blocking finding is open but the review doesn't approve: should-fix findings are open, it was incomplete, it flagged a prompt-injection attempt, the PR is a draft, it's a large PR (review.full_before_approval_lines) that waits for a full review, or it needs a person's approval (gate.human_approval).",
          ),
        changes: z
          .string()
          .min(1)
          .default("Requires Changes")
          .describe("Set when blocking findings are open: the review requests changes."),
        approved: z
          .string()
          .min(1)
          .default("Approved")
          .describe(
            "Set when no blocking or should-fix finding is open, also with gate.approve: false. On a draft, a large PR (review.full_before_approval_lines) that waits for a full review, or one that needs a person's approval (gate.human_approval), the pending label is set instead, with gate.approve: false too.",
          ),
      })
      .strict()
      .prefault({})
      .describe("The three status labels LGTMoose keeps on a PR: pending, changes and approved."),
    /**
     * A suggested plan for confirming the change works, in the summary (NIC-1242). Off unless the
     * repository opts in. Read at the PR's base, like the rest of this file.
     */
    verify_plan: z
      .object({
        enabled: z
          .boolean()
          .default(false)
          .describe(
            "true: the summary has a How to verify section, three to eight scenarios with steps and the expected result, each marked as covered by an existing test or manual. Made once per head commit on the fast tier. Advice only: it never changes the decision.",
          ),
      })
      .strict()
      .prefault({})
      .describe("A suggested verification plan in the summary."),
    /**
     * The walkthrough in the summary (NIC-1641): what the PR does and its changes by area. On
     * unless the repository turns it off. Read at the PR's base, like the rest of this file.
     */
    walkthrough: z
      .object({
        enabled: z
          .boolean()
          .default(true)
          .describe(
            "true: a full review's summary has a walkthrough: two sentences on what the pull request does and a table of its changes by area, written on the fast tier from the title, the description and the file list. Incremental reviews have none. Advice only: it never changes the decision.",
          ),
      })
      .strict()
      .prefault({})
      .describe("A walkthrough of the pull request in a full review's summary."),
    /**
     * Verify runs (NIC-1319): how to start this repository's app for `@lgtmoose verify`. Only
     * the block on the PR's base branch counts, and only where the deployment lists the
     * repository. Not `verify_plan`, which runs nothing. Validated on its own when a run is asked
     * for (`parseVerifyRunsBlock`), so an invalid block never fails a review: here it reads as
     * left out.
     *
     * The parsed `RepoConfig.verify` decides no run: it's parsed from whichever commit the config
     * was read at, often the PR's head. Code that decides on a run must call
     * `parseVerifyRunsBlock` at the branch tips instead. Its one use is the review's config, read
     * at the base: a block there asks the verification planner for scenarios too (NIC-1322).
     */
    verify: verifyRunsRepoSchema
      .optional()
      .catch(undefined)
      .describe(
        "Verify runs: how @lgtmoose verify starts this repository's app in an isolated runner. Read from branch tips only: the base branch's block sets a run up, and the default branch's must list the base branch. Needs the deployment to list the repository. Left out: off. See docs/verify.md.",
      ),
    /**
     * The monthly learnings sync PR (NIC-838). Off unless the repository opts in: it needs the
     * App to have Contents and Pull requests write access. Read at the tip of the default
     * branch each time the sync runs.
     */
    learnings: z
      .object({
        sync: z
          .object({
            enabled: z
              .boolean()
              .default(false)
              .describe(
                "true: once a month LGTMoose opens or updates a PR from the lgtmoose/learnings-sync branch that writes this repository's active learnings to .lgtmoose/learnings.md. Removing one of the repository's learnings from the file in that PR retires it when the PR merges. Needs the App to have Contents: write and Pull requests: write.",
              ),
          })
          .strict()
          .prefault({})
          .describe("The monthly learnings sync PR."),
      })
      .strict()
      .prefault({})
      .describe("The monthly PR that writes this repository's learnings into the repository."),
    /**
     * Spend caps for this repository (NIC-1079): lower than the deployment's, never higher. Read
     * at the PR's base, like the rest of this file, so a PR can't change its own.
     */
    budgets: repoBudgetsSchema,
  })
  .strict();

export type RepoConfigInput = z.input<typeof repoConfigSchema>;
export type RepoConfig = z.output<typeof repoConfigSchema>;

/** Validates an already-parsed repo config object and fills defaults. */
export function parseRepoConfig(input: unknown, source = ".lgtmoose.yaml"): RepoConfig {
  const result = repoConfigSchema.safeParse(input ?? {});
  if (!result.success) {
    throw new ConfigError(
      source,
      result.error.issues.map((issue) => ({
        path: formatPath(issue.path),
        message: issue.message,
        keys: issue.path,
        ...(issue.code === "unrecognized_keys" ? { unknownKeys: issue.keys } : {}),
      })),
    );
  }
  return result.data;
}

/** The YAML in a .lgtmoose.yaml file; a `ConfigError` when it isn't YAML. */
function readYaml(text: string | undefined, source: string): unknown {
  try {
    return text === undefined ? undefined : parseYaml(text);
  } catch (error) {
    if (error instanceof YAMLParseError) {
      const line = error.linePos?.[0]?.line;
      throw new ConfigError(source, [
        {
          path: "",
          message: `not valid YAML${line ? ` (line ${line})` : ""}: ${error.message}`,
          ...(line ? { line } : {}),
        },
      ]);
    }
    throw error;
  }
}

/**
 * The line, from 1, of the key at `path` in the YAML `text`, or of the deepest part of the path
 * that's there: a missing key has none of its own. Undefined when none is. Aliases aren't followed.
 */
export function yamlKeyLine(text: string, path: readonly PropertyKey[]): number | undefined {
  const lineCounter = new LineCounter();
  let node: unknown = parseDocument(text, { lineCounter }).contents;
  let offset: number | undefined;
  for (const part of path) {
    if (isMap(node)) {
      const pair = node.items.find(
        ({ key }) => isScalar(key) && String(key.value) === String(part),
      );
      if (pair === undefined || !isScalar(pair.key)) break;
      offset = pair.key.range?.[0] ?? offset;
      node = pair.value;
    } else if (isSeq(node)) {
      node = node.items[Number(part)];
      offset = (node as { range?: readonly number[] | null } | undefined)?.range?.[0] ?? offset;
    } else break;
  }
  return offset === undefined ? undefined : lineCounter.linePos(offset).line;
}

/** Parses the text of a .lgtmoose.yaml file. A missing or empty file gives the defaults. */
export function parseRepoConfigYaml(
  text: string | undefined,
  sourceOrOptions:
    string | { source?: string; defaultRulepacks?: readonly string[] } = ".lgtmoose.yaml",
): RepoConfig {
  const source =
    typeof sourceOrOptions === "string"
      ? sourceOrOptions
      : (sourceOrOptions.source ?? ".lgtmoose.yaml");
  const defaultRulepacks =
    typeof sourceOrOptions === "string" ? undefined : sourceOrOptions.defaultRulepacks;
  const raw = readYaml(text, source);
  const parsed = parseRepoConfig(raw, source);
  const hasExplicit =
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    Object.hasOwn(raw, "rulepacks");
  if (!hasExplicit && defaultRulepacks !== undefined && defaultRulepacks.length > 0) {
    return { ...parsed, rulepacks: [...defaultRulepacks] };
  }
  return parsed;
}

/**
 * `decline.blocking_by` from the text of a .lgtmoose.yaml file, validated on its own (NIC-1203):
 * lowercased, empty when there's none. Throws a `ConfigError` naming its keys when the list is
 * invalid, or the file isn't YAML. The rest of the file isn't looked at, so a problem elsewhere
 * doesn't refuse the author, and an invalid list never fails a review (`repoConfigSchema` reads
 * it as empty).
 */
export function parseDeclineList(text: string | undefined, source = ".lgtmoose.yaml"): string[] {
  const data = readYaml(text, source);
  const raw =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>).decline
      : undefined;
  const result = declineSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new ConfigError(
      source,
      result.error.issues.map((issue) => ({
        path: formatPath(["decline", ...issue.path]),
        message: issue.message,
        keys: ["decline", ...issue.path],
        ...(issue.code === "unrecognized_keys" ? { unknownKeys: issue.keys } : {}),
      })),
    );
  }
  return result.data.blocking_by;
}

/** The three status labels (pending, changes, approved), so callers never hard-code them. */
export function statusLabels(config: RepoConfig): readonly [string, string, string] {
  return [config.labels.pending, config.labels.changes, config.labels.approved];
}

/**
 * The `verify:` block from the text of a .lgtmoose.yaml file, validated on its own (NIC-1319):
 * undefined when there's none. Throws a `ConfigError` naming its keys when the block is invalid,
 * or the file isn't YAML. The rest of the file isn't looked at, so a problem elsewhere doesn't
 * refuse a run, and an invalid block never fails a review (`repoConfigSchema` reads it as left
 * out). Read this at branch tips only: the base branch, and the default branch for `branches`.
 */
export function parseVerifyRunsBlock(
  text: string | undefined,
  source = ".lgtmoose.yaml",
): VerifyRunsBlock | undefined {
  const data = readYaml(text, source);
  const raw =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>).verify
      : undefined;
  if (raw === undefined || raw === null) return undefined;
  // One form or the other, never both: a block with `apps` is read as an apps block (NIC-1873).
  const schema = verifyRunsBlockSchema(raw);
  const result = schema.safeParse(raw);
  if (!result.success) {
    // With apps, a top-level key that goes on each app gets its own message in this error, not
    // "unknown key". The `@lgtmoose verify` reply names only the key's path, not the message; the
    // finding on a pull request's own copy shows both.
    const perApp = (path: readonly PropertyKey[], key: string) =>
      schema === verifyAppsBlockSchema &&
      path.length === 0 &&
      VERIFY_APPS_PER_APP_KEYS.includes(key);
    throw new ConfigError(
      source,
      // An unknown key is named by its own path, not the block's, so the reply can name it.
      result.error.issues.flatMap((issue) =>
        issue.code === "unrecognized_keys"
          ? issue.keys.map((key) => ({
              path: formatPath(["verify", ...issue.path, key]),
              message: perApp(issue.path, key) ? verifyAppsTopLevelIssue(key) : "unknown key",
              keys: ["verify", ...issue.path, key],
            }))
          : [
              {
                path: formatPath(["verify", ...issue.path]),
                message: issue.message,
                keys: ["verify", ...issue.path],
              },
            ],
      ),
    );
  }
  return result.data;
}
