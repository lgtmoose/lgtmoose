/**
 * TEMPORARY (NIC-1231): a stand-in for NIC-1230's `@lgtmoose/person-credentials` and its shared
 * vendor-terms text, until that branch lands. Delete this file and import from the package then.
 * It holds the contract only: nothing here stores a token.
 */

/** A person's stored Claude token, described without its value. */
export interface PersonCredentialDescription {
  /** When the current version was created. */
  storedAt: Date;
  login: string;
}

export interface PersonCredentialStore {
  store(userId: number, login: string, token: string): Promise<void>;
  /** Removes it, recoverable for 7 days. */
  remove(userId: number): Promise<void>;
  describe(userId: number): Promise<PersonCredentialDescription | undefined>;
}

/** The vendor-terms warning shown before a person stores their own Claude token. */
export const PERSON_CLAUDE_TOKEN_WARNING =
  "Warning: this stores a credential tied to your own Claude subscription plan. LGTMoose will use it to review the pull requests you open, and nobody else's. Check that your plan's terms allow this use: see docs/providers.md.";
