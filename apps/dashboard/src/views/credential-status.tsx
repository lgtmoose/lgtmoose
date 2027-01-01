import type { ReactNode } from "react";
import { expiryLabel, lastUseLabel } from "../format.js";
import type { Contributors, CredentialStatus, Waiting } from "../types.js";

/**
 * What a credential's status says: in the cards for your own and in the team's table, and which
 * ones need someone's attention, for Overview and the Team tab alike.
 */

export interface Problem {
  /** It has stopped working, so reviews can't use it. */
  broken: boolean;
  /** After "credentials". */
  says: string;
}

/** Whether the provider refused the credential stored now, not one removed or replaced since. */
function isRefused({ token, storedAt, lastUsedAt, lastUse }: CredentialStatus): boolean {
  if (lastUse?.outcome !== "refused" || token === "none") return false;
  return storedAt === undefined || lastUsedAt === undefined || storedAt <= lastUsedAt;
}

/** What's wrong with a credential, if anything that new ones would fix. */
export function problemOf(credential: CredentialStatus): Problem | undefined {
  const { expiry, expiresAt, runsOn } = credential;
  if (expiry === "expired" || runsOn === "expired") return { broken: true, says: "expired" };
  if (isRefused(credential)) return { broken: true, says: "were refused at their last use" };
  if (expiry !== "soon") return undefined;
  const day =
    expiresAt === undefined
      ? "soon"
      : `on ${new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`;
  return { broken: false, says: `expire ${day}` };
}

/** The pull requests waiting on someone's credentials, which only an owner is sent. */
function waitingPulls(waiting: Waiting | undefined): Waiting["pulls"] {
  return waiting?.scope === "owner" && waiting.available ? waiting.pulls : [];
}

const isYou = (data: Contributors, login: string): boolean =>
  data.rows.some((row) => row.you && row.login.toLowerCase() === login.toLowerCase());

/** Your own ones that wait, which an owner is sent with the rest. */
export const ownPulls = (data: Contributors, waiting: Waiting | undefined): Waiting["pulls"] =>
  waitingPulls(waiting).filter(({ author }) => isYou(data, author));

/** Those waiting on someone else's. */
export const othersPulls = (data: Contributors, waiting: Waiting | undefined): Waiting["pulls"] =>
  waitingPulls(waiting).filter(({ author }) => !isYou(data, author));

/**
 * The other people who need to store credentials, by login in lower case: those with some that
 * have a problem, and the authors of pull requests that wait.
 */
export function needAttention(
  data: Contributors,
  waiting: Waiting | undefined,
): ReadonlySet<string> {
  const troubled = data.rows.filter(
    ({ you, credentials }) => !you && credentials.some((one) => problemOf(one) !== undefined),
  );
  return new Set([
    ...troubled.map(({ login }) => login.toLowerCase()),
    ...othersPulls(data, waiting).map(({ author }) => author.toLowerCase()),
  ]);
}

const flagged = (flag: boolean, text: string): ReactNode =>
  flag ? <span className="sev-should_fix">{text}</span> : text;

export const expiryText = ({ expiresAt, expiry }: CredentialStatus): ReactNode =>
  flagged(expiry !== undefined && expiry !== "ok", expiryLabel(expiresAt, expiry));

export const lastUseText = ({ lastUse }: CredentialStatus): ReactNode =>
  flagged(lastUse !== undefined && lastUse.outcome !== "ok", lastUseLabel(lastUse));
