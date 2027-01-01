import { MAX_RETURN_LENGTH } from "@lgtmoose/config/browser";

/** Pure helpers for the dashboard pages: routes, labels and numbers. No DOM. */

export type Route =
  /** The home page after sign-in (NIC-1502): a card per page, with what needs looking at. */
  | { page: "overview" }
  | { page: "welcome" }
  /** `repo`: one repository's own page. */
  | { page: "repos"; repo?: string | undefined }
  /** `pr` only with `repo`: one pull request's findings (NIC-1142). */
  | { page: "findings"; repo: string | undefined; pr?: number | undefined }
  /** `pr` only with `repo`: one pull request's runs (NIC-1145). */
  | { page: "runs"; repo: string | undefined; pr?: number | undefined }
  | { page: "learnings"; status: LearningStatus }
  | { page: "usage" }
  | { page: "acceptance" }
  | { page: "bootstrap" }
  /** Your own credentials, and for an owner their `team`'s: who opened reviewed PRs (NIC-1231). */
  | { page: "contributors"; view?: "team" }
  /** Runtime settings (NIC-1408): changed by org owners, read by everyone else. */
  | { page: "settings"; section?: SettingsSectionId }
  | { page: "extension"; extensionId: string; path: string; search: string }
  | { page: "signed-out"; error: string | undefined };

/** The Settings page's sections, as `/settings?section=` names them, in the page's order. */
export const SETTINGS_SECTIONS = [
  "repositories",
  "models",
  "spend",
  "reviews",
  "commands",
  "tickets",
  "access",
  "verify",
  "ignored",
  "other",
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number];

const SETTINGS_TITLES: Readonly<Record<SettingsSectionId, string>> = {
  repositories: "Repositories and rules",
  models: "Models",
  spend: "Spend",
  reviews: "Reviews",
  commands: "Commands",
  tickets: "Tickets",
  access: "Access",
  verify: "Verify environments",
  ignored: "Ignored overrides",
  other: "Other",
};

/** A section's name; `keys`: its person has the organization's model keys there too. */
export function settingsTitle(id: SettingsSectionId, { keys }: { keys: boolean }): string {
  return id === "models" && keys ? "Models and keys" : SETTINGS_TITLES[id];
}

/** What's typed in a search, as the words each thing found must have. */
export const wordsOf = (text: string): string[] => text.toLowerCase().split(/\s+/).filter(Boolean);

export function hasWords(text: string, words: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return words.every((word) => lower.includes(word));
}

export interface RouteExtensionMatcher {
  id: string;
  matchesRoute(pathname: string): boolean;
}

export type LearningStatus = "pending" | "active" | "retired";
export const LEARNING_STATUSES: readonly LearningStatus[] = ["pending", "active", "retired"];

function learningStatus(value: string | null): LearningStatus {
  return (LEARNING_STATUSES as readonly (string | null)[]).includes(value)
    ? (value as LearningStatus)
    : "pending";
}

export const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The largest pull request number the API takes: Postgres's `int4`, as the server checks. */
export const MAX_PR_NUMBER = 2_147_483_647;

/** A pull request number from the location: digits only, from 1 to `MAX_PR_NUMBER`. */
function pullNumber(value: string | null): number | undefined {
  if (value === null || !/^[1-9][0-9]{0,9}$/.test(value)) return undefined;
  const number = Number(value);
  return number <= MAX_PR_NUMBER ? number : undefined;
}

function hasControlOrUnsafeLead(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) return true;
  if (path.length > 1 && path.charCodeAt(1) <= 32) return true;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Validates a root-relative path without protocol-relative (`//`), backslash, or control prefixes. */
export function safeRootPath(candidate: string): string | undefined {
  if (hasControlOrUnsafeLead(candidate)) return undefined;
  try {
    return new URL(candidate, "https://dashboard.invalid").origin === "https://dashboard.invalid"
      ? candidate
      : undefined;
  } catch {
    return undefined;
  }
}

/** Extracts a root-relative path from a legacy `#/...` dashboard hash, leaving fragment anchors untouched. */
export function legacyHashToPath(hash: string): string | undefined {
  if (!hash.startsWith("#/")) return undefined;
  return safeRootPath(hash.slice(1));
}

/**
 * The link that signs in and returns to the address asked for, filters included. The API decides:
 * it returns only to the dashboard's own pages, and to the overview for anything else
 * (`signInReturn` in apps/control). It wouldn't return to an address over `MAX_RETURN_LENGTH`, and
 * a link that long can be refused, so then the link has none.
 */
export function signInHref(location: string): string {
  const { page } = parseRoute(location);
  return page === "overview" || page === "signed-out" || location.length > MAX_RETURN_LENGTH
    ? "/api/auth/login"
    : `/api/auth/login?next=${encodeURIComponent(location)}`;
}

/**
 * The page a dashboard location names, such as `/findings?repo=acme/api` (or a legacy `#/findings`).
 * Root (`/` or `""`) is the Overview; any unknown path defaults to Repositories.
 */
export function parseRoute(
  location: string,
  extensions: readonly RouteExtensionMatcher[] = [],
): Route {
  const withoutHash = location.startsWith("#") ? location.slice(1) : location;
  const [rawPath = "", search = ""] = withoutHash.split("?", 2);
  let normalized = rawPath;
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  const path = normalized === "" || normalized.startsWith("/") ? normalized : `/${normalized}`;
  const params = new URLSearchParams(search);
  const repoParam = params.get("repo") ?? undefined;
  const repo = repoParam !== undefined && REPO.test(repoParam) ? repoParam : undefined;
  switch (path) {
    case "":
    case "/":
      return { page: "overview" };
    case "/welcome":
      return { page: "welcome" };
    case "/repos":
      return repo === undefined ? { page: "repos" } : { page: "repos", repo };
    case "/findings": {
      const pr = repo === undefined ? undefined : pullNumber(params.get("pr"));
      return pr === undefined ? { page: "findings", repo } : { page: "findings", repo, pr };
    }
    case "/runs": {
      const pr = repo === undefined ? undefined : pullNumber(params.get("pr"));
      return pr === undefined ? { page: "runs", repo } : { page: "runs", repo, pr };
    }
    case "/learnings":
      return { page: "learnings", status: learningStatus(params.get("status")) };
    case "/usage":
      return { page: "usage" };
    case "/acceptance":
      return { page: "acceptance" };
    case "/bootstrap":
      return { page: "bootstrap" };
    case "/contributors":
      return params.get("view") === "team"
        ? { page: "contributors", view: "team" }
        : { page: "contributors" };
    case "/settings": {
      const section = SETTINGS_SECTIONS.find((id) => id === params.get("section"));
      return section === undefined ? { page: "settings" } : { page: "settings", section };
    }
    case "/signed-out":
      return { page: "signed-out", error: params.get("error") ?? undefined };
    default: {
      const matched = extensions.find((extension) => extension.matchesRoute(path));
      if (matched !== undefined) {
        return { page: "extension", extensionId: matched.id, path, search };
      }
      return { page: "repos" };
    }
  }
}

export function routePath(route: Route): string {
  if (route.page === "overview") return "/";
  if (route.page === "signed-out") return "/signed-out";
  if (route.page === "extension") {
    const normalized = route.path.startsWith("/") ? route.path : `/${route.path}`;
    return route.search === "" ? normalized : `${normalized}?${route.search}`;
  }
  if (
    route.page === "welcome" ||
    route.page === "usage" ||
    route.page === "acceptance" ||
    route.page === "bootstrap"
  ) {
    return `/${route.page}`;
  }
  if (route.page === "contributors") {
    return route.view === undefined ? "/contributors" : `/contributors?view=${route.view}`;
  }
  if (route.page === "settings") {
    return route.section === undefined ? "/settings" : `/settings?section=${route.section}`;
  }
  if (route.page === "learnings") {
    return route.status === "pending" ? "/learnings" : `/learnings?status=${route.status}`;
  }
  if (route.repo === undefined) return `/${route.page}`;
  const repo = `/${route.page}?repo=${encodeURIComponent(route.repo)}`;
  return route.page !== "repos" && route.pr !== undefined ? `${repo}&pr=${route.pr}` : repo;
}

const LEARNING_TITLES: Readonly<Record<LearningStatus, string>> = {
  pending: "Learnings waiting for approval",
  active: "Active learnings",
  retired: "Retired learnings",
};

/** A page's title, from its address alone; an extension's page has its own. */
export function routeTitle(route: Route): string | undefined {
  switch (route.page) {
    case "overview":
      return "Overview";
    case "welcome":
      return "Welcome to LGTMoose Cloud";
    case "repos":
      return route.repo ?? "Repositories";
    case "findings":
      if (route.repo === undefined) return "Open findings";
      return route.pr === undefined
        ? `Open findings in ${route.repo}`
        : `${route.repo}#${route.pr}`;
    case "runs":
      if (route.repo === undefined) return "Review runs";
      return route.pr === undefined
        ? `Review runs in ${route.repo}`
        : `Review runs on ${route.repo}#${route.pr}`;
    case "learnings":
      return LEARNING_TITLES[route.status];
    case "usage":
      return "Provider usage";
    case "acceptance":
      return "Acceptance by rule category";
    case "bootstrap":
      return "Learn from history";
    case "contributors":
      return route.view === "team" ? "Team" : "Your credentials";
    case "settings":
      return "Settings";
    default:
      return undefined;
  }
}

/**
 * The findings or runs API's query for a page: all, one repository's, or one pull request's.
 */
export function findingsQuery(repo: string | undefined, pr: number | undefined): string {
  if (repo === undefined) return "";
  const query = `?repo=${encodeURIComponent(repo)}`;
  return pr === undefined ? query : `${query}&pr=${pr}`;
}

/**
 * What a finding's answer is, if it has one, such as "Fixed: waiting for recheck by octocat".
 * Once a run has given its reason it can't close yet (NIC-1202), that says what it waits for.
 */
export function answerState(finding: {
  fixClaimedAt?: string | undefined;
  fixClaimedBy?: string | undefined;
  blocker?: unknown;
}): string | undefined {
  if (finding.fixClaimedAt === undefined) return undefined;
  if (finding.blocker !== undefined) {
    return finding.fixClaimedBy === undefined ? "Marked fixed" : `Fixed by ${finding.fixClaimedBy}`;
  }
  return finding.fixClaimedBy === undefined
    ? "Fixed: waiting for recheck"
    : `Fixed: waiting for recheck by ${finding.fixClaimedBy}`;
}

/** The longest decline reason the API keeps (`MAX_DECLINE_REASON` in @lgtmoose/core). */
export const DECLINE_REASON_LIMIT = 2000;

/** Why a decline reason can't be sent as it is, or undefined when it can. */
export function declineReasonProblem(reason: string): string | undefined {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return "A decline needs a reason.";
  if (trimmed.length > DECLINE_REASON_LIMIT) {
    return `The reason is ${trimmed.length} characters; at most ${DECLINE_REASON_LIMIT}.`;
  }
  if (trimmed.includes("\u0000")) return "The reason can't contain a NUL character.";
  return undefined;
}

/** Why the API refused an answer to a finding, in words for the page. */
export function answerRefusal(status: number, error: string | undefined): string {
  const said = error === undefined ? "" : `: ${error}`;
  switch (status) {
    case 400:
      return `The answer wasn't accepted${said}.`;
    case 403:
      return error ?? "You can't answer this finding.";
    case 404:
      return "That finding isn't there any more, or isn't yours to see.";
    case 409:
      return error ?? "That finding can't take this answer now.";
    case 503:
      return "The dashboard couldn't answer just now. Try again in a moment.";
    default:
      return `The dashboard API answered ${status}${said}.`;
  }
}

/** Why the API refused a change to your credentials, in words for the page (NIC-1231). */
export function tokenRefusal(status: number, error: string | undefined): string {
  switch (error) {
    case "confirm-terms":
      return "Confirm that you've read the warning first.";
    case "not-a-claude-token":
      return "That isn't a Claude token. Run claude setup-token and paste the token it prints (it starts with sk-ant-oat).";
    case "sign-in-again":
      return "Sign out and in again first: this session doesn't know your GitHub user ID.";
    case "store-failed":
      // For any change: a store, a removal, a rename or a move.
      return "The change couldn't be made just now. Try again in a moment.";
    case "bad-body":
      // Too long (the API takes 4 KiB at most), or not something the form sent.
      return "That doesn't look like a token. Paste only the token line from claude setup-token: it starts with sk-ant-oat.";
    case "bad-name":
      return "That name can't be used. Pick a shorter one.";
    case "not-a-credential":
      return "That isn't the kind of credential you picked. Check it and paste it again.";
    case "bad-auth":
      return "This provider doesn't take that kind of credential.";
    case "use-the-cli":
      return "Store this kind of credential with the CLI instead.";
    case "unknown-provider":
      return "This deployment has no such personal provider. Reload the page.";
    default:
      return `The dashboard API answered ${status}.`;
  }
}

/**
 * What the card for your own credential for one provider offers (NIC-1231, NIC-2618):
 *
 * - `cli`: docker compose, where the dashboard can't reach tokens: the CLI on the host does it.
 * - `sign-in-again`: the session doesn't know the person's GitHub user ID.
 * - `unknown`: your accounts couldn't be looked up. Nothing is offered then: which one a change
 *   is to isn't known, and it never claims there's none.
 * - `accounts`: the ones you have, if any, and the forms.
 */
export function ownCardMode(
  data: { manage?: string | undefined; canChange: boolean },
  own: unknown,
): "cli" | "sign-in-again" | "unknown" | "accounts" {
  if (data.manage === "cli") return "cli";
  if (!data.canChange) return "sign-in-again";
  return own === undefined ? "unknown" : "accounts";
}

/**
 * A moment something ends, by the viewer's clock and with its zone: "14:20 GMT+1" today, else
 * with the day.
 */
export function until(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const today = date.toDateString() === now.toDateString();
  return date.toLocaleString(undefined, {
    ...(today ? {} : { day: "numeric", month: "short" }),
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

type AccountState = {
  state: string;
  expiry?: string | undefined;
  restingUntil?: string | undefined;
  restingReason?: string | undefined;
};

/** Whether one of your accounts can be used now, and what to do when it can't. */
export function accountState(
  one: AccountState,
  now?: Date,
): { badge: string; tone: "accent" | "warning" | "danger" | "neutral"; hint?: string } {
  if (one.expiry === "expired") {
    return {
      badge: "Expired",
      tone: "danger",
      hint: "The provider refuses it by now. Replace it.",
    };
  }
  if (one.state === "ready" || one.restingUntil === undefined) {
    return { badge: "Ready", tone: "accent" };
  }
  const time = until(one.restingUntil, now);
  if (one.state !== "resting") {
    return {
      badge: "Not known",
      tone: "neutral",
      hint: `It may be resting until ${time}: we couldn't check whether that's from before you last stored it.`,
    };
  }
  if (one.restingReason === "auth") {
    return {
      badge: `Refused, resting until ${time}`,
      tone: "danger",
      hint: "The provider refused it. If it was revoked, replace it.",
    };
  }
  return {
    badge: `Resting until ${time}`,
    tone: "warning",
    hint: "Bought credits or raised the plan? Replace it, with the same credential if you like, to end the wait.",
  };
}

/** What's stored for one account, by the day: "Claude token …, stored 3 Dec 2026, expires …". */
export function accountDetails(one: {
  auth?: string | undefined;
  storedAt?: string | undefined;
  expiresAt?: string | undefined;
  expiry?: string | undefined;
}): string {
  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
  const expires = { ok: "expires", soon: "expires soon, on", expired: "expired" };
  return [
    ...(one.auth === undefined ? [] : [authLabel(one.auth)]),
    one.storedAt === undefined ? "stored" : `stored ${day(one.storedAt)}`,
    ...(one.expiresAt === undefined
      ? []
      : [`${expires[one.expiry as keyof typeof expires] ?? "expires"} ${day(one.expiresAt)}`]),
  ].join(", ");
}

/** Why another account can't be added now, and what can be done. */
export function accountsFullText(own: {
  accounts: readonly unknown[];
  removed: number;
  freeAt?: string | undefined;
}): string {
  const count = own.accounts.length;
  const have = `You have ${count} account${count === 1 ? "" : "s"}`;
  const replace = "You can replace one you have at any time.";
  if (own.removed === 0) return `${have}, the most a provider takes. ${replace}`;
  const counts =
    own.removed === 1 ? "one you removed still counts" : `${own.removed} you removed still count`;
  const free =
    own.freeAt === undefined ? "" : ` There's room again on ${until(own.freeAt)}, or soon after.`;
  return `${have}, and ${counts} until deleted: that's the most a provider takes.${free} ${replace}`;
}

/** What the form says about a stored credential: when, and its expiry where it has one. */
export function storedStatus(own: {
  storedAt?: string | undefined;
  expiresAt?: string | undefined;
  expiry?: string | undefined;
}): string {
  // Without the version's date (Secrets Manager didn't give one), no placeholder dashes.
  if (own.storedAt === undefined) return "A token is stored.";
  // Only a Claude token from claude setup-token expires.
  if (own.expiresAt === undefined) return `Stored ${when(own.storedAt)}.`;
  return `Stored ${when(own.storedAt)}. Expires: ${expiryLabel(own.expiresAt, own.expiry)}.`;
}

/** An auth method, in words for the page. */
export function authLabel(auth: string): string {
  switch (auth) {
    case "oauth-token":
      return "Claude token (claude setup-token)";
    case "api-key":
      return "API key";
    case "access-token":
      return "Codex access token";
    case "chatgpt-login":
      return "ChatGPT sign-in (auth.json)";
    default:
      return auth;
  }
}

/**
 * What the page says once the API took a store or remove, from what it answered: when the token
 * was stored, or until when a removed one can be recovered.
 */
export function tokenChangeMessage(
  action: "store" | "remove",
  reply: Record<string, unknown>,
  /**
   * The provider: its harness and auth, for where to revoke a removed one (a Claude token's by
   * default), and its remove command, with its `--id`. `counts`: a removed one still counts
   * toward the accounts the provider takes, until it's deleted (NIC-2618).
   */
  provider: {
    harness?: string;
    auth?: string | undefined;
    removeCommand?: string;
    counts?: boolean;
  } = {},
): string {
  const revoke = revokeAdvice(provider.harness, provider.auth);
  const cliRemove = provider.removeCommand ?? CLI_REMOVE;
  if (action === "store") {
    // The same token stored again keeps when it was first stored: said as that.
    const first = reply.firstStoredKept === true ? "first stored " : "";
    const stored =
      typeof reply.storedAt === "string"
        ? `Your token is stored (${first}${when(reply.storedAt)}).`
        : "Your token is stored.";
    // Its tags weren't updated, or only its first-stored date: the same warnings as the CLI's.
    if (reply.tagged === false) {
      return `${stored} Its tags couldn't be updated, so its expiry counts from now, not from when this token was first stored. Storing the same token again retries, and keeps the date it was first stored.`;
    }
    if (reply.dateTagged === false) {
      return `${stored} When it was first stored couldn't be read, so its expiry counts from now. Storing the same token again retries, and keeps the date it was first stored.`;
    }
    return stored;
  }
  if (reply.status === "already-removed") return "Your token was already removed.";
  if (reply.status === "missing") return "You had no token stored.";
  // The token was overwritten, so LGTMoose no longer uses it. Its secret, earlier versions and
  // all, is only deleted after the recovery window, or not yet scheduled for deletion at all.
  if (reply.scheduled === false) {
    return `LGTMoose no longer uses your token, but its secret couldn't be scheduled for deletion. Remove it again with ${cliRemove} to schedule it. ${revoke}`;
  }
  return typeof reply.recoverableUntil === "string"
    ? `LGTMoose no longer uses your token. Its secret, with every version, is deleted on ${when(reply.recoverableUntil)}. ${provider.counts === true ? STILL_COUNTS : keptAfterRestore("before then")} ${revoke}`
    : `LGTMoose no longer uses your token. ${revoke}`;
}

/**
 * What storing a new token within the recovery window does to the removed one: the secret is
 * restored and kept, so the removed token's version stays in it (readable by version ID).
 */
function keptAfterRestore(within: string): string {
  return `If you store a new token ${within}, the secret is kept, and the removed token's version stays in it, though LGTMoose never uses it.`;
}

/** What removing one of several accounts, or any but the first, leaves until it's deleted. */
const STILL_COUNTS =
  "Until it's deleted, it still counts toward the most accounts a provider takes.";

/** Removing a token from LGTMoose doesn't revoke it: only Anthropic can. */
export const REVOKE_ADVICE =
  "If the token may have leaked, revoke it with Anthropic too, in your claude.ai settings.";
/**
 * How to remove the legacy Claude token from the command line (also schedules a secret a removal
 * left). A provider's own has its `--id` (`removeCommand`).
 */
const CLI_REMOVE = "pnpm lgtmoose auth remove --mine";

/**
 * Whether the page is still the one a change was sent from, after its own re-render: exactly one
 * render since (that one), and the same location. Otherwise the person moved on, and a message
 * about the change would land on another page.
 */
export function sameView(
  sent: { renders: number; location: string },
  now: { renders: number; location: string },
): boolean {
  return now.renders === sent.renders + 1 && now.location === sent.location;
}

/**
 * Whether the form puts a refused paste back in its field: when the API said what was wrong with
 * it (400), so the person can fix it rather than paste again. Never after it was taken.
 */
export function refillAfter(status: number): boolean {
  return status === 400;
}

/** Where to revoke a credential LGTMoose no longer uses, by the provider's harness and auth. */
export function revokeAdvice(harness: string | undefined, auth?: string): string {
  // Both Anthropic harnesses take an Anthropic API key.
  if (
    auth === "api-key" &&
    (harness === undefined || harness === "claude-code" || harness === "agent-sdk")
  ) {
    return "If the API key may have leaked, revoke it with Anthropic too, in the Anthropic Console.";
  }
  switch (harness) {
    case "codex":
      return "If it may have leaked, revoke it with OpenAI too.";
    case "grok-build":
      return "If it may have leaked, revoke it with Grok Build too.";
    // A provider the config no longer has: its harness isn't known.
    case "unknown":
      return "If it may have leaked, revoke it where it was issued too.";
    default:
      return REVOKE_ADVICE;
  }
}

/**
 * The Remove button's confirmation, with the deployment's recovery window. `what` names it:
 * your Claude token by default, else one provider's credential.
 */
export function removeConfirmText(
  recoveryDays: number | undefined,
  what?: { name: string; harness: string; auth?: string; counts?: boolean },
): string {
  const name = what === undefined ? "your Claude token" : what.name;
  const revoke = revokeAdvice(what?.harness, what?.auth);
  const after =
    what?.counts === true ? STILL_COUNTS : keptAfterRestore(`within those ${recoveryDays} days`);
  return recoveryDays === undefined
    ? `Remove ${name}? LGTMoose stops using it at once. ${revoke}`
    : `Remove ${name}? LGTMoose stops using it at once. Its secret, with every version, is deleted after ${recoveryDays} days. ${after} ${revoke}`;
}

/**
 * Whether the token form sends what's in its field: only once the warning is confirmed. Until
 * then the field keeps what was pasted, so ticking the box doesn't mean pasting it again.
 */
export function tokenSubmission(
  value: string,
  confirmed: boolean,
): { send: true; token: string } | { send: false; problem: string } {
  if (!confirmed) return { send: false, problem: tokenRefusal(400, "confirm-terms") };
  return { send: true, token: value };
}

/**
 * The token field's attributes (NIC-1231). Not `type="password"`: browsers ignore
 * `autocomplete="off"` on one, and a form with one that goes away on submit looks like a
 * sign-in, so they offer to save the token in a password manager, which syncs it. A text field,
 * masked with CSS (`.masked` in app.css), with nothing that names it a password, isn't offered.
 */
export function tokenInputAttributes(auth = "oauth-token"): Record<string, string> {
  return {
    type: "text",
    class: "masked",
    required: "",
    autocomplete: "off",
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: "false",
    // Password-manager extensions that read these leave the field alone too.
    "data-1p-ignore": "true",
    "data-lpignore": "true",
    "data-form-type": "other",
    "aria-label": auth === "oauth-token" ? "Claude token from claude setup-token" : authLabel(auth),
    placeholder: PLACEHOLDERS[auth] ?? "",
  };
}

/** What a pasted credential starts with, as a hint in its field. */
const PLACEHOLDERS: Record<string, string> = {
  "oauth-token": "sk-ant-oat…",
  "api-key": "API key",
  "access-token": "Access token",
};

/** Where the dashboard can't see tokens (docker compose). */
export const NOT_HERE = "Not available here";

/**
 * Whether a person's reviews run on their own credential for one personal provider, in words for
 * the Contributors page (NIC-1231).
 * "Couldn't check" when the store didn't answer just now: never "Shared provider" by default.
 * The viewer's own row without a user ID (a session from before they were kept) says to sign in
 * again; other people's say no ID is recorded for them yet.
 */
export function runsOnLabel(row: {
  bot: boolean;
  you: boolean;
  userId?: number | undefined;
  token: string;
  runsOn: string;
}): string {
  // A bot's always on the shared provider, whatever its token state: under docker compose too.
  if (row.bot) return "Shared provider (bot)";
  // Personal tokens off (or none stored): the shared provider, whether or not tokens can be seen.
  // Nothing stored for this provider: its turn falls to the next one, then the shared ones.
  if (row.runsOn === "shared") return row.token === "none" ? "None stored" : "Shared provider";
  if (row.token === "unavailable") return NOT_HERE;
  if (row.userId === undefined) {
    return row.you ? "Unknown: sign in again" : "Unknown (no user ID recorded yet)";
  }
  if (row.runsOn === "unknown") return "Couldn't check";
  // Stored a year ago: refused, so reviews fall back to the shared provider.
  if (row.runsOn === "expired") return "Expired token: not used";
  return row.runsOn === "own" ? "Own credential" : "Shared provider";
}

/** The limits NIC-1230 records as a person's fallback reason, in words. */
const LIMIT_NAMES: Record<string, string> = {
  rate_limit: "rate limit",
  plan_limit: "plan limit",
};

/** Why a credential can't be used for now: a limit, or "refused". */
export function restReason(reason: string | undefined): string {
  return reason === "auth" ? "refused" : (LIMIT_NAMES[reason ?? ""] ?? "limit");
}

/** How the last use of a person's token went (NIC-1231), in words for the page. */
export function lastUseLabel(
  lastUse:
    { outcome: string; fellBackTo?: string | undefined; reason?: string | undefined } | undefined,
): string {
  if (lastUse === undefined) return "—";
  const fell = lastUse.fellBackTo === undefined ? "" : `, fell back to ${lastUse.fellBackTo}`;
  switch (lastUse.outcome) {
    case "ok":
      return "OK";
    case "refused":
      return `Refused${fell}`;
    case "failed":
      return `Failed${fell}`;
    case "limit":
      return `Hit a ${LIMIT_NAMES[lastUse.reason ?? ""] ?? "limit"}${fell}`;
    case "fell-back":
      return `Fell back${fell === "" ? "" : ` to ${lastUse.fellBackTo}`}`;
    default:
      return lastUse.outcome;
  }
}

/** When a token expires, and a warning once it's within a month or so of it (NIC-1231). */
export function expiryLabel(expiresAt: string | undefined, expiry: string | undefined): string {
  if (expiresAt === undefined) return "—";
  const date = when(expiresAt);
  if (expiry === "expired") return `Expired ${date}: store a new one`;
  if (expiry === "soon") return `${date}: expires soon, store a new one`;
  return date;
}

/** What the sign-in page says for the API's error codes; unknown codes get a generic line. */
export function signInMessage(error: string | undefined): string | undefined {
  switch (error) {
    case undefined:
      return undefined;
    case "denied":
      return "Sign-in was cancelled on GitHub.";
    case "expired":
      return "The sign-in took too long or didn't match. Try again.";
    case "not-member":
      return "Your GitHub account isn't a member of an organization this LGTMoose reviews for.";
    case "not-configured":
      return "The dashboard's GitHub sign-in isn't set up yet. Run lgtmoose deploy again, then add the callback URL to the GitHub App.";
    default:
      return "Sign-in failed. Try again in a moment.";
  }
}

export const SEVERITY_LABELS: Record<string, string> = {
  blocking: "Blocking",
  should_fix: "Should fix",
  nit: "Nit",
};

export function severityLabel(severity: string): string {
  return SEVERITY_LABELS[severity] ?? severity;
}

/** The author's credential the reply doesn't name: beside named ones, a row that never named it. */
function unnamedAuthorCredential(named: readonly string[] | undefined): string {
  return named === undefined || named.length === 0
    ? "author's credential"
    : "author's credential (provider not recorded)";
}

/**
 * Who ran a run's batches, for the Runs page (NIC-1335): the deployment's providers, then the PR
 * author's personal ones as "<id> (author's)" to those who may see them (org owners and the
 * author), then "author's credential" when their credential ran batches the reply doesn't name:
 * for anyone else, or recorded before personal providers were named. Beside named ones, that's
 * an older row, "author's credential (provider not recorded)". "—" when none is recorded.
 */
export function runProvidersLabel(run: {
  providers: readonly string[];
  personalProviders?: readonly string[] | undefined;
  authorCredential?: boolean | undefined;
}): string {
  const names = [
    ...run.providers,
    ...(run.personalProviders ?? []).map((id) => `${id} (author's)`),
    ...(run.authorCredential === true ? [unnamedAuthorCredential(run.personalProviders)] : []),
  ];
  return names.length === 0 ? "—" : names.join(", ");
}

export function money(usd: number | undefined): string {
  return usd === undefined ? "—" : `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
}

/**
 * Who pays for a provider's or a credential's use (NIC-1499), as the API labels it, such as
 * "Person's plan"; "Unknown" when the API couldn't say.
 */
export function payerLabel(payer: { label: string } | undefined): string {
  if (payer === undefined || payer.label === "") return "Unknown";
  return `${payer.label.charAt(0).toUpperCase()}${payer.label.slice(1)}`;
}

/** A share such as 0.625 as `63%`; "—" without one. */
export function percent(share: number | undefined): string {
  return share === undefined || !Number.isFinite(share) ? "—" : `${Math.round(share * 100)}%`;
}

export function count(value: number): string {
  return value.toLocaleString("en-US");
}

/** Why the API refused to change a learning, in words for the page. */
export function learningRefusal(status: number, reason: string | undefined): string {
  if (status === 403) return reason ?? "You can't change this learning.";
  if (status === 404) return "That learning isn't there any more, or isn't yours to see.";
  return `The dashboard API answered ${status}.`;
}

/** A timestamp as the browser's local date and time; "—" without one. */
export function when(iso: string | undefined): string {
  if (iso === undefined) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

// "1 day ago", not "yesterday": it counts blocks of 24 hours, not days on the calendar.
const AGO = new Intl.RelativeTimeFormat("en", { numeric: "always" });
const AGO_UNITS = [
  ["minute", 60, 60],
  ["hour", 3600, 24],
  ["day", 86_400, 30],
  ["month", 2_629_800, 12],
  ["year", 31_557_600, Infinity],
] as const;

/** How long ago something was: "just now", "3 hours ago", "1 day ago". Undefined for no date. */
export function ago(iso: string | undefined, now = Date.now()): string | undefined {
  const seconds = (now - Date.parse(iso ?? "")) / 1000;
  if (!Number.isFinite(seconds)) return undefined;
  if (seconds < 60) return "just now";
  const [unit, size] =
    AGO_UNITS.find(([, one, most]) => Math.floor(seconds / one) < most) ?? AGO_UNITS[4];
  return AGO.format(-Math.max(1, Math.floor(seconds / size)), unit);
}

/** How long a run took, such as `3m 20s`; "—" until it finished. */
export function duration(startedAt: string | undefined, finishedAt: string | undefined): string {
  if (startedAt === undefined || finishedAt === undefined) return "—";
  const seconds = Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const minutes = Math.floor(seconds / 60);
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds % 60}s`;
}

/** The PR's page on GitHub: built from parts already validated, never from free text. */
/**
 * A review comment's URL on github.com, built from its repository, PR and ID (never a URL from
 * the API): an inline comment's discussion, or a submitted review.
 */
export function reviewCommentUrl(
  repo: string,
  number: number,
  commentId: number,
  inline: boolean,
): string | undefined {
  const pull = pullRequestUrl(repo, number);
  if (pull === undefined || !Number.isSafeInteger(commentId) || commentId <= 0) return undefined;
  return `${pull}#${inline ? "discussion_r" : "pullrequestreview-"}${commentId}`;
}

export function pullRequestUrl(repo: string, number: number): string | undefined {
  if (!REPO.test(repo) || !Number.isSafeInteger(number) || number <= 0) return undefined;
  return `https://github.com/${repo}/pull/${number}`;
}

/** A list setting's values from typed text: comma-separated, blanks dropped. Empty: none. */
export function listValue(text: string): string[] {
  return text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/** A setting's value for the page: "not set" for none, JSON for anything that isn't a string. */
export function settingValue(value: unknown): string {
  if (value === null || value === undefined) return "not set";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Where a setting's value comes from, such as "set by octocat on 12/9/2026". */
export function settingSource(setting: {
  source: string;
  updatedBy?: string | undefined;
  updatedAt?: string | undefined;
}): string {
  if (setting.source !== "database") return "from the deploy file";
  const by = setting.updatedBy === undefined ? "" : ` by ${setting.updatedBy}`;
  const date = setting.updatedAt === undefined ? undefined : new Date(setting.updatedAt);
  const on =
    date === undefined || Number.isNaN(date.getTime()) ? "" : ` on ${date.toLocaleDateString()}`;
  return `set${by}${on}`;
}
