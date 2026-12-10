import { readFile, stat } from "node:fs/promises";
import {
  DescribeSecretCommand,
  type DescribeSecretCommandOutput,
} from "@aws-sdk/client-secrets-manager";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  PERSON_CREDENTIAL_TAGS,
  PERSON_REMOVED_DESCRIPTION,
  SECRET_NAMES,
  type PullAuthor,
} from "@lgtmoose/config";
import type { PullRequest } from "@lgtmoose/pipeline";
import { secretFile } from "./local/secrets.js";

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
   * The auth method `userId`'s stored credential for `providerId` was stored for, as the
   * Contributors page reads it (`PersonCredentialStore.describe`): its tag, or `oauth-token` for
   * the old Claude-only secret. Undefined when none is stored or it isn't tagged. Unchecked: the
   * caller checks it against the provider's harness. Throws when it can't tell.
   */
  auth?(userId: number, providerId: string): Promise<string | undefined>;
}

/** The old Claude-only name of `personSecretNames`, whose credential is always `oauth-token`. */
const LEGACY_AUTH = "oauth-token";

/**
 * The secret names a person's credential for one personal provider may be under, in order: the
 * per-provider name, then, for the deprecated `personalCredentials.claude`'s provider
 * (`LEGACY_PERSONAL_PROVIDER_ID`), the old Claude-only name its tokens may still be at. The old
 * name is looked at only when the per-provider secret doesn't exist at all, as the broker does
 * (`describePersonSecret`): one that's a removal's tombstone or scheduled for deletion is the
 * person's credential, not stored (`storedUnder`).
 */
export function personSecretNames(userId: number, providerId: string): string[] {
  const names = [SECRET_NAMES.personProvider(userId, providerId)];
  if (providerId === LEGACY_PERSONAL_PROVIDER_ID) names.push(SECRET_NAMES.person(userId));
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
type SecretState = "stored" | "removed" | "absent";

/**
 * Whether the person stored a credential for each of `providerIds`, by `state` of each name in
 * `personSecretNames`' order: the first that exists decides; only one that doesn't exist at all
 * (`absent`) goes on to the next name.
 */
async function storedUnder(
  userId: number,
  providerIds: readonly string[],
  state: (name: string) => Promise<SecretState>,
): Promise<string[]> {
  const found = await Promise.all(
    providerIds.map(async (id) => {
      for (const name of personSecretNames(userId, id)) {
        const seen = await state(name);
        if (seen !== "absent") return seen === "stored";
      }
      return false;
    }),
  );
  return providerIds.filter((_, i) => found[i] === true);
}

/**
 * The lookup on AWS: one `DescribeSecret` per name (`personSecretNames`), never `GetSecretValue`.
 * The control task's role may describe `lgtmoose/person/*` and read none of it.
 */
export function awsAuthorCredentials(describe: DescribeSecret): AuthorCredentialLookup {
  const state = async (name: string): Promise<SecretState> => {
    try {
      const described = await describe(new DescribeSecretCommand({ SecretId: name }));
      return describedAsStored(described) ? "stored" : "removed";
    } catch (error) {
      if (notFound(error)) return "absent";
      throw error;
    }
  };
  return {
    stored: (userId, providerIds) => storedUnder(userId, providerIds, state),
    async auth(userId, providerId) {
      for (const [at, name] of personSecretNames(userId, providerId).entries()) {
        let described: DescribeSecretCommandOutput;
        try {
          described = await describe(new DescribeSecretCommand({ SecretId: name }));
        } catch (error) {
          if (notFound(error)) continue;
          throw error;
        }
        if (!describedAsStored(described)) return undefined;
        if (at > 0) return LEGACY_AUTH;
        return described.Tags?.find((tag) => tag.Key === PERSON_CREDENTIAL_TAGS.auth)?.Value;
      }
      return undefined;
    },
  };
}

/**
 * The lookup under docker compose: whether the person's secret file is in the person secrets
 * directory (`lgtmoose__person__<user id>__<provider id>`, or `lgtmoose__person__<user id>` for
 * the deprecated Claude-only name) and isn't empty. Removing deletes the file at once, so there is
 * no tombstone to look for. A file the runner can't read still counts: the broker reports it
 * (`personal credential problem`) when it leases it.
 */
export function composeAuthorCredentials(personDir: string): AuthorCredentialLookup {
  // An empty file is there, so the old name isn't looked at, as the broker reads it.
  const state = async (name: string): Promise<SecretState> => {
    try {
      const info = await stat(secretFile(personDir, name));
      return info.isFile() && info.size > 0 ? "stored" : "removed";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  };
  return {
    stored: (userId, providerIds) => storedUnder(userId, providerIds, state),
    // The auth method is in `<file>.auth` beside the secret, as the compose store writes it.
    async auth(userId, providerId) {
      for (const [at, name] of personSecretNames(userId, providerId).entries()) {
        const seen = await state(name);
        if (seen === "absent") continue;
        if (seen === "removed") return undefined;
        if (at > 0) return LEGACY_AUTH;
        const text = await readFile(`${secretFile(personDir, name)}.auth`, "utf8").catch(() => "");
        return text.trim() || undefined;
      }
      return undefined;
    },
  };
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
