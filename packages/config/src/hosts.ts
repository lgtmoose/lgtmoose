import { z } from "zod";

/** An exact lowercase hostname: no scheme, port or wildcard. */
export const hostname = z
  .string()
  .regex(
    /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/,
    "use an exact lowercase hostname, without scheme, port or wildcard",
  );

/** GitHub's own domains (github.com, its API, raw content, assets, uploads and ghe.com). */
const GITHUB_DOMAINS = [
  "github.com",
  "githubusercontent.com",
  "githubassets.com",
  "githubapp.com",
  "ghe.com",
] as const;

/**
 * Whether a host is one of GitHub's, which `extraEgressHosts` refuses: the sandbox holds no
 * GitHub token, and an allowed GitHub host would let a steered model write to it with any token
 * it was given in the PR. A GitHub Enterprise Server on its own domain can't be told apart.
 * Verify runs refuse them too: the runner must never reach GitHub.
 */
export function isGitHubHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return GITHUB_DOMAINS.some((domain) => name === domain || name.endsWith(`.${domain}`));
}
