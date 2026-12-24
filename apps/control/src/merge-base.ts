import { githubPullReader } from "@lgtmoose/pipeline";
import type { GitHubClient } from "@lgtmoose/poster";

/**
 * The merge base of a base commit and a head (NIC-2363), for a caller with no pull request reader:
 * the reconciler and the conversation handler.
 */
export async function mergeBaseOf(
  client: Pick<GitHubClient, "request">,
  repo: { owner: string; repo: string },
  baseSha: string,
  headSha: string,
): Promise<string> {
  const reader = githubPullReader((path) => client.request("GET", path));
  if (reader.mergeBase === undefined) throw new Error("The reader compares no commits.");
  return reader.mergeBase({ ...repo, number: 0 }, baseSha, headSha);
}

/**
 * Whether something kept for a head was made for the diff a run reads (NIC-2369): at the same
 * head, the diff changes only with the merge base. One kept before its merge base (`made`) was
 * recorded is taken as made for it, unless the run found that the diff changed since the head's
 * last review (`diffChanged`).
 */
export function madeForDiff(
  made: string | undefined,
  mergeBase: string,
  diffChanged: boolean,
): boolean {
  return made === undefined ? !diffChanged : made === mergeBase;
}
