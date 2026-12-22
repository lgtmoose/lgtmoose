import type { ChatAccount, Principal } from "../contracts/index.js";

/** What the chat platform says about an account (Slack's `users.info`). */
export interface ChatProfile {
  /** The profile email. Slack returns it only with the `users:read.email` scope. */
  readonly email: string | undefined;
  /** Slack's `is_email_confirmed`: the person proved they own the address. */
  readonly emailConfirmed: boolean;
  /** Deactivated or deprovisioned (Slack's `deleted`). */
  readonly deactivated: boolean;
}

export interface IdentitySource {
  /** The account's profile, or undefined when the platform doesn't know it. */
  profile(account: ChatAccount): Promise<ChatProfile | undefined>;
  /**
   * The coworker's person with this email, from its own person list, or undefined. The list is
   * the coworker's, kept by an admin, so a Slack profile can't add itself to it.
   */
  personByEmail(email: string): Promise<string | undefined>;
}

export type PrincipalResult =
  | { readonly ok: true; readonly principal: Principal }
  | { readonly ok: false; readonly reason: IdentityRefusal; readonly reply: string };

export type IdentityRefusal = "unknown-account" | "deactivated" | "no-confirmed-email" | "unmapped";

const REPLIES: Record<IdentityRefusal, string> = {
  "unknown-account": "Sorry, I can't tell who you are, so I can't help with this one.",
  deactivated: "Sorry, this account is deactivated.",
  "no-confirmed-email":
    "Sorry, I can't match your account to a person: it has no confirmed email I can read.",
  unmapped:
    "Sorry, I don't have you on my list of people yet. Ask an admin to add you with `/coworker people add`, then try again.",
};

/**
 * Who a turn acts for (NIC-1504): the person whose confirmed email the chat account has. Anything
 * short of that is refused before a turn starts, so a turn never runs as nobody or as someone
 * else:
 * - an account the platform doesn't know, or one that is deactivated;
 * - an account with no email, or one whose email isn't confirmed;
 * - an email that isn't on the coworker's person list.
 *
 * Emails are compared trimmed and in lower case. The lookup doesn't check the account's workspace:
 * pass only accounts from the home workspace. Admission (`admit`) refuses askers from another
 * workspace and shared channels, so the chat handler and the audience check see no others.
 */
export async function resolvePrincipal(
  source: IdentitySource,
  account: ChatAccount,
): Promise<PrincipalResult> {
  const profile = await source.profile(account);
  if (profile === undefined) {
    return refuse("unknown-account");
  }
  if (profile.deactivated) {
    return refuse("deactivated");
  }
  const email = profile.email?.trim().toLowerCase();
  if (!profile.emailConfirmed || email === undefined || email === "") {
    return refuse("no-confirmed-email");
  }
  const personId = await source.personByEmail(email);
  if (personId === undefined) {
    return refuse("unmapped");
  }
  return { ok: true, principal: { personId, chat: account } };
}

function refuse(reason: IdentityRefusal): PrincipalResult {
  return { ok: false, reason, reply: REPLIES[reason] };
}

/**
 * The audience check's `personFor` port (NIC-1426): the same rules as `resolvePrincipal`, so a
 * channel member counts as a person only when they could ask the coworker themselves.
 */
export async function personFor(
  source: IdentitySource,
  account: ChatAccount,
): Promise<string | undefined> {
  const result = await resolvePrincipal(source, account);
  return result.ok ? result.principal.personId : undefined;
}
