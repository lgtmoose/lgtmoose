import { parseRepoConfigYaml, type RepoConfig } from "@lgtmoose/config";
import { GitHubError, repoPath, type GitHubClient } from "@lgtmoose/poster";
import { z } from "zod";

const contentReply = z.object({ content: z.string(), encoding: z.string() });

/**
 * The text of a file at a commit or branch (`ref`), read with the contents API: undefined when
 * there's none. Throws when it can't be read.
 */
export async function fileTextAt(
  client: Pick<GitHubClient, "request">,
  repo: string,
  path: string,
  ref: string,
): Promise<string | undefined> {
  const [owner = "", name = ""] = repo.split("/");
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  try {
    const reply = contentReply.parse(
      await client.request(
        "GET",
        `${repoPath({ owner, repo: name })}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
      ),
    );
    if (reply.encoding !== "base64") throw new Error(`${path} isn't base64-encoded.`);
    return Buffer.from(reply.content, "base64").toString("utf8");
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return undefined;
    throw error;
  }
}

/**
 * The text of the repo config (`.lgtmoose.yaml`) at a commit or branch (`ref`), read with the
 * contents API: undefined when there's none. Throws when it can't be read.
 */
export function repoConfigTextAt(
  client: Pick<GitHubClient, "request">,
  repo: string,
  ref: string,
): Promise<string | undefined> {
  return fileTextAt(client, repo, ".lgtmoose.yaml", ref);
}

/**
 * The repo config (`.lgtmoose.yaml`) at a commit or branch (`ref`): the defaults when there's
 * none, as the review uses. Read at the PR's base, never its head, so a PR can't change how it's
 * handled. Throws when the config can't be read, and a `ConfigError` when it isn't valid.
 */
export async function repoConfigAt(
  client: Pick<GitHubClient, "request">,
  repo: string,
  ref: string,
): Promise<RepoConfig> {
  return parseRepoConfigYaml(await repoConfigTextAt(client, repo, ref));
}
