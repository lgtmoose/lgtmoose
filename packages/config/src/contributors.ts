/**
 * Shared bot detection, login normalization, and UTC billing-period helpers (`NIC-1553`).
 * Placed in `@lgtmoose/config` so `@lgtmoose/core`, `@lgtmoose/db`, `@lgtmoose/pipeline`, and
 * `apps/control` all share one definition without adding workspace dependency edges.
 */

/** Normalized lowercased logins of known automation / system accounts. */
export const KNOWN_BOT_LOGINS: ReadonlySet<string> = new Set([
  "dependabot",
  "dependabot-preview",
  "renovate",
  "github-actions",
  "lgtmoose",
  "coderabbitai",
  "codecov",
  "coveralls",
  "snyk-bot",
  "greenkeeper",
  "allcontributors",
  "semantic-release-bot",
  "mergify",
  "kodiak-robot",
  "bors",
  "imgbot",
  "depfu",
  "pyup-bot",
  "restyled-io",
  "pre-commit-ci",
  "deepsource-autofix",
  "sonarcloud",
  "copilot-swe-agent",
  "swe-agent",
  "web-flow",
  "ghost",
]);

export type ContributorSourceKind = "pr_opened" | "pr_push" | "pr_commit";

export interface ContributorCandidate {
  login: string;
  userId?: number | undefined;
  type?: string | undefined;
  botActor?: boolean | undefined;
}

/** Trims and lowercases a GitHub login for canonical comparison and deduplication. */
export function normalizeContributorLogin(login: string): string {
  return login.trim().toLowerCase();
}

/**
 * True when a GitHub login belongs to a bot or non-human automation account:
 * - empty/whitespace login
 * - `[bot]` or `[app]` suffix (case-insensitive)
 * - known automation accounts (`dependabot`, `dependabot-preview`, `renovate`, `github-actions`,
 *   `lgtmoose`, `web-flow`, `ghost`, etc.)
 */
export function isBotLogin(login: string): boolean {
  const normalized = normalizeContributorLogin(login);
  if (normalized === "") return true;
  if (normalized.endsWith("[bot]") || normalized.endsWith("[app]")) return true;
  return KNOWN_BOT_LOGINS.has(normalized);
}

/**
 * True when a GitHub account metadata record represents a bot (`botActor: true`,
 * `type` equals `"Bot"` case-insensitively, or `isBotLogin(login)`).
 */
export function isBotUser(user: {
  login: string;
  type?: string | undefined;
  botActor?: boolean | undefined;
}): boolean {
  if (user.botActor === true) return true;
  if (user.type?.trim().toLowerCase() === "bot") return true;
  return isBotLogin(user.login);
}

/** A GitHub App's bot login. No person's login can have a bracket. */
export const BOT_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*\[bot\]$/;

/** Whether a login has LGTMoose's name, as its own App's and a second install's do by default. */
export function isLgtmooseLogin(login: string): boolean {
  return login.toLowerCase().includes("lgtmoose");
}

/**
 * Whether the deploy config's `autoReviewBots` has the bot `login`: the exact login, ignoring
 * case, as `review.trusted_bots` matches. Never LGTMoose's own, whatever the list says.
 */
export function isAutoReviewBot(bots: readonly string[] | undefined, login: string): boolean {
  if (bots === undefined || isLgtmooseLogin(login)) return false;
  return bots.some((bot) => bot.toLowerCase() === login.toLowerCase());
}

/** Returns the UTC billing month key (`YYYY-MM`) for `at` (defaults to now). */
export function getBillingPeriodKey(at: Date = new Date()): string {
  const ms = at.getTime();
  if (!Number.isFinite(ms)) {
    throw new RangeError("Billing period date must be a valid Date.");
  }
  return at.toISOString().slice(0, 7);
}
