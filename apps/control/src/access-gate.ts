import {
  accessPolicy,
  chainFor,
  mineCommand,
  personalProviders,
  type ChainConfig,
  type ChainDecision,
  type ProviderConfig,
  type RepoConfig,
} from "@lgtmoose/config";
import type { CheckConclusion } from "@lgtmoose/core";
import type { BatchAttempt, PullRequest } from "@lgtmoose/pipeline";
import { lookUpAuthor, pullAuthorKind, type AuthorCredentialLookup } from "./author-credentials.js";
import type { ControlDeps } from "./ports.js";
import type { RunManifest } from "./prepare.js";

/**
 * The access gate: with personal providers (`credentials: "personal"`), a PR whose author hasn't
 * stored a credential for any of them isn't reviewed (`access.whenMissing: "block"`), and the PR
 * says so, in a check run and one comment (`credentialsNotice`), edited in place. Bots and forks,
 * which can't store one, are skipped quietly (`access.bots: "skip"`). The prepare step decides
 * this before it clones or reserves any spend.
 */

/** The hidden marker the one credentials comment on a PR carries, to find and edit it. */
export const CREDENTIALS_NOTICE_MARKER = "lgtmoose:credentials-required";

/**
 * The object that says a PR has a credentials notice (the gate posted one: turned away, or
 * `notify`), so only its runs look for the notice to edit (`noteCredentialsAdded`): another PR's
 * post step doesn't list its comments for one it never got. Holds the comment's ID, or `done`
 * once the notice says the PR was reviewed on the author's credentials.
 */
export function credentialsNoticeKey(repo: string, prNumber: number): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isSafeInteger(prNumber)) {
    throw new Error(`Not a pull request: ${JSON.stringify(repo)}#${prNumber}`);
  }
  return `pulls/${repo.toLowerCase()}/${prNumber}/credentials-notice.json`;
}

/** The check run on a PR whose author has no credential stored. */
export const CREDENTIALS_CHECK_TITLE = "Add your credentials to get a review";

/**
 * The check run's title when a batch that runs on its author's credentials only ran out of them
 * (`access.whenLimited` of `next-personal` or `wait`): the review is incomplete, not failed.
 */
export const WAITING_ON_AUTHOR_TITLE = "Waiting on the author's credentials";

/**
 * What a review that waits on its author says when the lookup of their credentials failed
 * (`RunManifest.authorOnly.unchecked`): every personal provider was tried, and they may have
 * stored none.
 */
export const UNCHECKED_CREDENTIALS_NOTICE =
  "LGTMoose couldn't check which credentials the author has stored, so it tried each one. If they've added none, they can add one, then push or ask for a review.";

/**
 * Whether the access gate skips this PR as a bot's or a fork's (`access.bots: "skip"`), which
 * needs no lookup: the prepare step decides it before the review's trigger, so a skipped PR gets
 * no waiting or CI check run asking for a label or a command that would never review it.
 */
export function skipsBotOrFork(
  chain: ChainConfig | undefined,
  pr: Pick<PullRequest, "authorId" | "authorType" | "fromFork">,
): boolean {
  if (chain === undefined || legacyOnly(chain) || personalProviders(chain).length === 0) {
    return false;
  }
  if (pullAuthorKind(pr).kind === "person") return false;
  return chainFor(chain, { kind: "bot" }).kind === "skip";
}

/**
 * Whether the deployment uses only the deprecated `personalCredentials: { claude: true }`, not
 * providers marked personal: it keeps today's behaviour (no lookup, no gate, no notice, and the
 * shared providers when the author's token is limited). A config can't have both.
 */
export function legacyOnly(
  config: Pick<ChainConfig, "providers" | "personalCredentials">,
): boolean {
  return (
    config.personalCredentials.claude &&
    !config.providers.some((provider) => provider.credentials === "personal")
  );
}

/**
 * The gate's decision for a PR, with whose credentials it runs on:
 *
 * - No personal provider: `chainFor`'s shared-only review, nothing looked up.
 * - The deprecated `personalCredentials.claude`: today's behaviour. Nothing is looked up, the
 *   author (a person, from the base repository) is named for their token, and no notice is
 *   posted, so a deployment that hasn't moved to personal providers sees no change.
 * - Personal providers: the author's stored credentials, by `DescribeSecret` (`lookup`). When
 *   that fails (`unknown`), the run goes on as if everything were stored (the broker finds out
 *   what is), and no notice is posted: a wrong "add your credentials" is worse than none. The
 *   policy holds all the same: with `whenLimited` of `next-personal` or `wait`, the batches still
 *   never move to the shared providers, and the review says the lookup failed if it ends up
 *   waiting on the author (`UNCHECKED_CREDENTIALS_NOTICE`). Under `wait`, the batches try every
 *   personal provider rather than stay on a first one, which can't be known.
 */
export async function accessDecision(
  chain: ChainConfig | undefined,
  lookup: AuthorCredentialLookup | undefined,
  pr: Pick<PullRequest, "authorId" | "authorType" | "fromFork">,
  log: (message: string, fields?: Record<string, unknown>) => void,
): Promise<{
  decision: ChainDecision;
  userId?: number;
  legacy: boolean;
  unknown?: true;
  /**
   * The personal providers the author stored, as looked up (left out when it failed). Under
   * `wait`, `decision.personal` is only the reviewer's: the verifier picks its own from these.
   */
  stored?: string[];
}> {
  const config: ChainConfig = chain ?? {
    providers: [],
    personalCredentials: { claude: false, concurrency: 2 },
    roles: {},
  };
  const personal = personalProviders(config);
  const ids = personal.map((provider) => provider.id);
  const legacy = personal.length > 0 && legacyOnly(config);
  if (personal.length === 0) {
    return { decision: chainFor(config, { kind: "bot" }), legacy: false };
  }
  const known =
    legacy || lookup === undefined
      ? await lookUpAuthor({ stored: async () => ids }, pr, ids, log)
      : await lookUpAuthor(lookup, pr, ids, log);
  if (known.kind === "unknown") {
    const assumed = chainFor(config, { kind: "person", userId: known.userId, stored: ids });
    // `whenLimited: "wait"` waits on the author's first stored credential, but which is first
    // isn't known: every personal provider is tried, in order, and none is stayed on (prepare
    // sets no `stayWhenLimited`). The policy still keeps the batches off the shared providers.
    const decision =
      assumed.kind === "review" && accessPolicy(config).whenLimited === "wait"
        ? { ...assumed, personal }
        : assumed;
    return { decision, userId: known.userId, legacy, unknown: true };
  }
  const decision = chainFor(config, known);
  const userId = known.kind === "person" ? known.userId : undefined;
  // Legacy: no notice (see above).
  const quiet = legacy && decision.kind === "review" ? { ...decision, notice: false } : decision;
  return {
    decision: quiet,
    ...(userId === undefined ? {} : { userId }),
    legacy,
    ...(known.kind === "person" ? { stored: [...known.stored] } : {}),
  };
}

/** A person's name for what a personal provider accepts, by harness and auth method. */
export function authMethodName(harness: string, method: string): string {
  const anthropic = harness === "claude-code" || harness === "agent-sdk";
  if (anthropic && method === "oauth-token") return "Claude plan token";
  if (anthropic && method === "api-key") return "Anthropic API key";
  if (harness === "codex" && method === "chatgpt-login") return "ChatGPT sign-in";
  if (harness === "codex" && method === "access-token") return "ChatGPT access token";
  if (harness === "codex" && method === "api-key") return "OpenAI API key";
  if (harness === "grok-build" && method === "api-key") return "Grok Build API key";
  return `${harness} ${method}`;
}

function accepts(provider: ProviderConfig): string {
  const names = provider.authMethods.map((method) => authMethodName(provider.harness, method));
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/**
 * The commands that store a provider's credential, one for each method it accepts (the same the
 * CLI and the Contributors page give, `mineCommand`), each with what it stores when there are
 * several. Methods one command covers (Grok Build's) are named once.
 */
function addCommands(provider: ProviderConfig): string {
  const byCommand = new Map<string, string[]>();
  for (const method of provider.authMethods) {
    const command = mineCommand(provider, method);
    byCommand.set(command, [
      ...(byCommand.get(command) ?? []),
      authMethodName(provider.harness, method),
    ]);
  }
  const commands = [...byCommand];
  if (commands.length === 0) return `\`${mineCommand(provider, "oauth-token")}\``;
  if (commands.length === 1) return `\`${commands[0]?.[0]}\``;
  return commands.map(([command, names]) => `\`${command}\` (${names.join(" or ")})`).join(", ");
}

/** How the notice names the review command: the App's handle, or the command alone. */
function reviewCommand(handle: string | undefined): string {
  return handle === undefined ? "the App's `review` command" : `\`@${handle} review\``;
}

/**
 * The one comment a PR whose author has no credential gets (`whenMissing: "block"`), or, with
 * `notify`, the same notice on a PR reviewed on the shared providers. Rendered from the config's
 * personal providers. The marker is added by the poster.
 */
export function credentialsNotice(input: {
  author: string;
  personal: readonly ProviderConfig[];
  handle: string | undefined;
  /** The dashboard's origin, when it's deployed. */
  dashboardUrl: string | undefined;
  /** `notify`: this PR is reviewed on the shared providers all the same (posted as it starts). */
  reviewedOnShared: boolean;
  /** A `review` or `full review` command on a commit that was reviewed, turned away. */
  reviewedHead?: boolean;
  /**
   * A push wouldn't start a review here (`label_once` took the label off, `on_push: manual`, or
   * automatic reviews are paused): the notice doesn't tell the author to push, only that a review
   * is queued once they add a credential (the reconciler queues the turned-away run again).
   */
  queuedOnceAdded?: boolean;
  /** The PR is a draft (NIC-2113): neither a push nor a stored credential starts a review. */
  draft?: boolean;
}): string {
  const who = `@${input.author}`;
  const own = `This deployment reviews each person's PRs on their own credentials, and ${who} hasn't added any.`;
  let lead = `**LGTMoose hasn't reviewed this pull request yet.** ${own}`;
  if (input.reviewedOnShared) {
    lead = `**LGTMoose will review this pull request on the deployment's shared credentials, for now.** This deployment is moving to review each person's PRs on their own credentials, and ${who} hasn't added any.`;
  } else if (input.reviewedHead === true) {
    lead = `**This commit was reviewed; a new review needs ${who}'s own credentials.** ${own}`;
  }
  const contributors =
    input.dashboardUrl === undefined
      ? undefined
      : `[Contributors page](${input.dashboardUrl.replace(/\/+$/, "")}/contributors)`;
  const rows = input.personal.map((provider) => {
    const cli = addCommands(provider);
    const add = contributors === undefined ? cli : `${contributors}, or ${cli}`;
    return `| \`${provider.id}\` | ${accepts(provider)} | ${add} |`;
  });
  let next = `Add one of these, then push or comment ${reviewCommand(input.handle)}:`;
  if (input.draft === true) {
    next = `Add one of these, then comment ${reviewCommand(input.handle)}:`;
  } else if (input.queuedOnceAdded === true) {
    next = "Add one of these, and LGTMoose queues a review once you have:";
  }
  return [
    lead,
    "",
    next,
    "",
    "| Provider | Accepts | Add it |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "Your credential is used only for PRs you open, never for anyone else's.",
  ].join("\n");
}

/** What the notice says once a run reviewed the PR on its author's own credential. */
export function credentialsAddedNotice(author: string, providerIds: readonly string[]): string {
  const on =
    providerIds.length === 0
      ? "own credentials"
      : `own credentials (${providerIds.map((id) => `\`${id}\``).join(", ")})`;
  return `**Credentials added.** LGTMoose reviewed this pull request on @${author}'s ${on}.`;
}

/** The check run a PR whose author has no credential gets, by the repo's `gate.check_run`. */
export function credentialsCheckRun(
  gate: RepoConfig["gate"],
  author: string,
  handle: string | undefined,
  /** A push wouldn't start a review here: as `credentialsNotice`'s `queuedOnceAdded`. */
  queuedOnceAdded = false,
  /** As `credentialsNotice`'s. */
  draft = false,
): { conclusion: CheckConclusion; title: string; summary: string } | undefined {
  if (gate.check_run === "off") return undefined;
  let then = `Then push, or comment ${reviewCommand(handle)}.`;
  if (draft) then = `Then comment ${reviewCommand(handle)}.`;
  else if (queuedOnceAdded) then = "A review is queued once they have.";
  return {
    // As a waiting PR's: a required check mustn't pass on code nobody reviewed.
    conclusion: gate.check_run === "required" ? "action_required" : "neutral",
    title: CREDENTIALS_CHECK_TITLE,
    summary: `This deployment reviews each person's pull requests on their own credentials, and @${author} hasn't added any. The comment on this pull request says how to add one. ${then}`,
  };
}

/**
 * Once a run reviewed the PR on its author's own credentials, its credentials notice, if the PR
 * has one, says so, and which provider (`credentialsAddedNotice`). Never creates one. Logged,
 * never thrown: the review stands either way.
 */
export async function noteCredentialsAdded(
  deps: Pick<ControlDeps, "github" | "log" | "store">,
  runId: string,
  manifest: Pick<RunManifest, "installationId" | "review" | "credentialsNotice">,
  attempts: readonly BatchAttempt[],
): Promise<void> {
  const notice = manifest.credentialsNotice;
  if (notice === undefined) return;
  const reviewed = attempts.filter(
    (attempt) => attempt.credential.kind === "person" && attempt.outcome === "reviewed",
  );
  if (reviewed.length === 0) return;
  // Which personal provider each ran on, when the attempt says.
  const providers = [
    ...new Set(
      reviewed.flatMap((attempt) => {
        const id = (attempt.credential as { providerId?: unknown }).providerId;
        return typeof id === "string" ? [id] : [];
      }),
    ),
  ].sort();
  const { target } = manifest.review;
  const pull = { owner: target.owner, repo: target.repo, pull: target.number };
  try {
    const github = await deps.github(manifest.installationId);
    const poster = github.poster(runId, pull);
    const done = await poster.editMarkedComment(
      pull,
      CREDENTIALS_NOTICE_MARKER,
      credentialsAddedNotice(notice.author, providers),
    );
    if (done === "edited") deps.log("credentials notice updated: reviewed on theirs", { runId });
    // Not found (in shadow mode, nothing is on GitHub to edit): the record stays, so a later run
    // looks again.
    if (done === "none") return;
    // Said: later runs needn't look for it. A run turned away again posts it anew, which
    // records it again.
    await deps.store.putText(
      credentialsNoticeKey(`${target.owner}/${target.repo}`, target.number),
      JSON.stringify({ done: true }),
    );
  } catch (error) {
    deps.log("credentials notice not updated", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What the reconciler needs to queue a PR again once its author stored a credential: the lookup
 * and the personal providers' ids. Undefined without providers marked personal (the deprecated
 * `personalCredentials.claude` turns nothing away).
 */
export function reconcileCredentials(
  config: ChainConfig | undefined,
  lookup: AuthorCredentialLookup,
): { lookup: AuthorCredentialLookup; personalIds: string[] } | undefined {
  if (config === undefined || legacyOnly(config)) return undefined;
  const personalIds = personalProviders(config).map((provider) => provider.id);
  return personalIds.length === 0 ? undefined : { lookup, personalIds };
}
