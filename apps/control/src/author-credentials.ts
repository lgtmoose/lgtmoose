import { stat } from "node:fs/promises";
import {
  DescribeSecretCommand,
  type DescribeSecretCommandOutput,
} from "@aws-sdk/client-secrets-manager";
import {
  FURTHER_PERSON_ACCOUNTS,
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_CREDENTIAL_TAGS,
  PERSON_REMOVED_DESCRIPTION,
  SECRET_NAMES,
  personStoredTag,
  type PullAuthor,
} from "@lgtmoose/config";
import type { PullRequest } from "@lgtmoose/pipeline";
import type { CredentialVersion } from "./credentials.js";
import { readAuthFile, secretFile, SecretUnreadableError } from "./local/secrets.js";

/**
 * Which personal providers a PR's author has a credential stored for (the access gate): the
 * control task asks before it clones, so a PR whose author stored none is turned away
 * (`access.whenMissing`) and the batches of one who did name only what they have.
 *
 * It only ever describes a secret, never reads one: on AWS a `DescribeSecret` on the person's
 * secret, under docker compose whether its file is there. A secret that doesn't exist, is
 * scheduled for deletion, or carries the description a removal leaves
 * (`PERSON_REMOVED_DESCRIPTION`) counts as not stored. What's in a stored one is the broker's to
 * find out when it leases it, as before.
 */
export interface AuthorCredentialLookup {
  /**
   * Of `providerIds`, those `userId` has a credential stored for, in the order given. Throws when
   * it can't tell (throttled, a network error, access denied): the caller then goes on as if it
   * didn't know, never as if nothing were stored.
   */
  stored(userId: number, providerIds: readonly string[]): Promise<string[]>;
  /**
   * Which credential `userId` has stored for `providerId` now (its version, or when it was
   * written, and its method), or `none`. Never its value. Throws when it can't tell, as `stored`.
   */
  current?(
    userId: number,
    providerId: string,
    /** Which of their accounts for it: the first when left out. */
    account?: number,
  ): Promise<CredentialVersion | "none">;
  /** How many accounts `userId` has stored for `providerId`. Throws when it can't tell. */
  accounts?(userId: number, providerId: string): Promise<number>;
}

/**
 * The secret names a person's credential for one personal provider may be under, in order: the
 * per-provider name, then, for the deprecated `personalCredentials.claude`'s provider
 * (`LEGACY_PERSONAL_PROVIDER_ID`), the old Claude-only name its tokens may still be at. The old
 * name is looked at only when the per-provider secret doesn't exist at all, as the broker does
 * (`describePersonSecret`): one that's a removal's tombstone or scheduled for deletion is the
 * person's credential, not stored (`storedUnder`). An account past the first has one name.
 */
export function personSecretNames(userId: number, providerId: string, account = 1): string[] {
  const names = [SECRET_NAMES.personProvider(userId, providerId, account)];
  if (account === 1 && providerId === LEGACY_PERSONAL_PROVIDER_ID) {
    names.push(SECRET_NAMES.person(userId));
  }
  return names;
}

/** `DescribeSecret`, as the lookup calls it. */
export type DescribeSecret = (
  command: DescribeSecretCommand,
) => Promise<DescribeSecretCommandOutput>;

function notFound(error: unknown): boolean {
  return (error as { name?: unknown } | undefined)?.name === "ResourceNotFoundException";
}

/** Whether a described secret holds a credential: it isn't being deleted or a removal's tombstone. */
export function describedAsStored(
  described: Pick<DescribeSecretCommandOutput, "DeletedDate" | "Description">,
): boolean {
  if (described.DeletedDate !== undefined) return false;
  return described.Description !== PERSON_REMOVED_DESCRIPTION;
}

/** What one secret name holds: a credential, a secret without one (removed), or no secret. */
type SecretState = CredentialVersion | "removed" | "absent";

/**
 * What the person stored for a provider, by `state` of each name in `personSecretNames`' order:
 * the first that exists decides; only one that doesn't exist at all (`absent`) goes on to the
 * next name.
 */
function lookupBy(state: (name: string) => Promise<SecretState>): Required<AuthorCredentialLookup> {
  const current = async (userId: number, providerId: string, account = 1) => {
    for (const name of personSecretNames(userId, providerId, account)) {
      const seen = await state(name);
      if (seen === "removed") return "none";
      if (seen !== "absent") return seen;
    }
    return "none";
  };
  const count = async (userId: number, providerId: string, numbers: readonly number[]) => {
    const found = await Promise.all(numbers.map((n) => current(userId, providerId, n)));
    return found.filter((state) => state !== "none").length;
  };
  return {
    current,
    accounts: (userId, providerId) => count(userId, providerId, [1, ...FURTHER_PERSON_ACCOUNTS]),
    async stored(userId, providerIds) {
      // The first account alone answers for most people; the others only when it's gone.
      const found = await Promise.all(
        providerIds.map(
          async (id) =>
            (await count(userId, id, [1])) > 0 ||
            (await count(userId, id, FURTHER_PERSON_ACCOUNTS)) > 0,
        ),
      );
      return providerIds.filter((_, i) => found[i]);
    },
  };
}

/**
 * The lookup on AWS: one `DescribeSecret` per name (`personSecretNames`), never `GetSecretValue`.
 * The control task's role may describe `lgtmoose/person/*` and read none of it.
 */
export function awsAuthorCredentials(describe: DescribeSecret): Required<AuthorCredentialLookup> {
  const state = async (name: string): Promise<SecretState> => {
    try {
      const described = await describe(new DescribeSecretCommand({ SecretId: name }));
      if (!describedAsStored(described)) return "removed";
      const currentVersion = Object.entries(described.VersionIdsToStages ?? {}).find(([, stages]) =>
        stages.includes("AWSCURRENT"),
      )?.[0];
      const auth = described.Tags?.find((tag) => tag.Key === PERSON_CREDENTIAL_TAGS.auth)?.Value;
      return { currentVersion, auth, personStoredAt: personStoredTag(described.Tags) };
    } catch (error) {
      if (notFound(error)) return "absent";
      throw error;
    }
  };
  return lookupBy(state);
}

/**
 * The lookup under docker compose: whether the person's secret file is in the person secrets
 * directory (`lgtmoose__person__<user id>__<provider id>`, or `lgtmoose__person__<user id>` for
 * the deprecated Claude-only name) and isn't empty. Removing deletes the file at once, so there is
 * no tombstone to look for. A file the runner can't read still counts: the broker reports it
 * (`personal credential problem`) when it leases it.
 */
export function composeAuthorCredentials(personDir: string): Required<AuthorCredentialLookup> {
  // An empty file is there, so the old name isn't looked at, as the broker reads it.
  const state = async (name: string): Promise<SecretState> => {
    try {
      const file = secretFile(personDir, name);
      const info = await stat(file);
      if (!info.isFile() || info.size === 0) return "removed";
      // The method's file is written with each store by the person, never with a refresh.
      try {
        const auth = await readAuthFile(`${file}.auth`);
        const personStoredAt = auth === undefined ? undefined : (await stat(`${file}.auth`)).mtime;
        return { currentSince: info.mtime, auth, personStoredAt };
      } catch (error) {
        // Still stored: the broker reports it when it leases it.
        if (error instanceof SecretUnreadableError) return { currentSince: info.mtime };
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  };
  return lookupBy(state);
}

/**
 * Who opened the PR, as `chainFor` takes it, without what they stored: a person by numeric GitHub
 * user ID when the PR comes from the base repository, else a bot or a fork. A PR whose head
 * repository is gone, or GitHub didn't say, counts as a fork; an author GitHub gave no user ID or
 * type for (a deleted account) as a bot. Nobody can store a credential for either.
 */
export function pullAuthorKind(
  pr: Pick<PullRequest, "authorId" | "authorType" | "fromFork">,
): { kind: "person"; userId: number } | { kind: "bot" } | { kind: "fork" } {
  if (pr.authorType === "bot") return { kind: "bot" };
  if (pr.fromFork !== false) return { kind: "fork" };
  if (
    pr.authorType !== "human" ||
    pr.authorId === undefined ||
    !Number.isSafeInteger(pr.authorId) ||
    pr.authorId <= 0
  ) {
    return { kind: "bot" };
  }
  return { kind: "person", userId: pr.authorId };
}

/**
 * The PR's author with what they have stored, for `chainFor`, or `unknown` when the lookup
 * failed: the caller then goes on as before the gate (the broker finds out what's stored), and
 * posts no notice it can't be sure of.
 */
export async function lookUpAuthor(
  lookup: AuthorCredentialLookup,
  pr: Pick<PullRequest, "authorId" | "authorType" | "fromFork">,
  personalIds: readonly string[],
  log: (message: string, fields?: Record<string, unknown>) => void,
): Promise<PullAuthor | { kind: "unknown"; userId: number }> {
  const author = pullAuthorKind(pr);
  if (author.kind !== "person") return author;
  try {
    return { ...author, stored: await lookup.stored(author.userId, personalIds) };
  } catch (error) {
    log("author credentials not looked up: going on as if unknown", {
      personalUserId: author.userId,
      error: error instanceof Error ? error.name || error.message : String(error),
    });
    return { kind: "unknown", userId: author.userId };
  }
}
