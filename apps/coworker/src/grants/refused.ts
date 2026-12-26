import { createHash } from "node:crypto";

import type { GrantLookup } from "./store.js";

/** The grant lookup the gateway reads, which also hears of a sign-in a source refused (NIC-1881). */
export interface RefusableGrantLookup extends GrantLookup {
  /** Records that the source answered this person's access token with 401. */
  refused(personId: string, source: string, accessToken: string): void;
}

/** The most refused sign-ins a worker remembers; the oldest is forgotten first. */
export const MAX_REFUSED = 1_000;

/**
 * A grant lookup that counts a grant as missing once its source refused its access token (NIC-1881),
 * so the person is offered none of the source's tools and is told to connect again. Some sources
 * revoke a token before it expires, as when the person signs out there. The grant isn't deleted:
 * connecting again stores a new access token, which is used, and so is a refreshed one.
 *
 * Only a digest of the refused token is kept, in this worker's memory: another worker, or this one
 * after a restart, finds the refusal again at its next call to the source.
 */
export function refusableGrants(inner: GrantLookup, max = MAX_REFUSED): RefusableGrantLookup {
  const refused = new Map<string, string>();
  return {
    async get(personId, source, slackUserId) {
      const grant = await inner.get(personId, source, slackUserId);
      const key = keyOf(personId, source);
      const mark = refused.get(key);
      if (grant === undefined || mark === undefined) return grant;
      if (mark === digest(grant.accessToken)) return undefined;
      // A new access token, from connecting again or a refresh.
      refused.delete(key);
      return grant;
    },
    refused(personId, source, accessToken) {
      const key = keyOf(personId, source);
      refused.delete(key);
      refused.set(key, digest(accessToken));
      if (refused.size > max) {
        const oldest = refused.keys().next().value;
        if (oldest !== undefined) refused.delete(oldest);
      }
    },
  };
}

function keyOf(personId: string, source: string): string {
  return `${personId}\n${source}`;
}

export function digest(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest("hex");
}
