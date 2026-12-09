import { z } from "zod";
import { hostname, isGitHubHost } from "./hosts.js";

/**
 * Verify runs (NIC-1247): on an explicit opt-in, LGTMoose starts a pull request's app in an
 * isolated runner and tests it. Not the verifier role, which checks findings, and not
 * `verify_plan`, which only suggests a plan in the summary: a verify run executes the PR's code.
 *
 * It's opt-in twice. The deployment lists the repositories that may run (`verify` in
 * lgtmoose.config.ts), and the repository says how to start its app in a `verify:` block of
 * `.lgtmoose.yaml`, read from branch tips only: the base branch's block sets the run up, and the
 * default branch's block must list the base branch too. Environment values live in Secrets
 * Manager (`SECRET_NAMES.verifyEnvironment`) or, under docker compose, in `secrets/verify/`;
 * a config file only ever names an environment.
 */

/** A repository as `owner/name`. Compared without case, as GitHub does. */
export const REPO_FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/**
 * A verify environment's name: lowercase letters, digits and hyphens. It's the last part of its
 * secret's name, so it can't hold a `/`, and never `_`, so its compose file name splits cleanly.
 */
export const VERIFY_ENVIRONMENT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** A variable's name in a verify environment, as a shell or a `.env` file has it. */
export const VERIFY_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The most variables one verify environment holds, and the most bytes its stored JSON takes. */
export const VERIFY_ENVIRONMENT_LIMITS = { variables: 100, bytes: 32 * 1024 } as const;

/** The issue a GitHub host in either `verify.hosts` gets: `@lgtmoose verify` names it in its reply. */
export const VERIFY_GITHUB_HOST_ISSUE =
  "GitHub's hosts can't be listed: a verify run must never reach GitHub";

const verifyHost = hostname.refine((host) => !isGitHubHost(host), VERIFY_GITHUB_HOST_ISSUE);

/**
 * The most repositories and approved hosts the deployment's `verify` lists. The conversation
 * Lambda gets them in one environment variable, and Lambda allows 4 KB for all of a function's
 * variables, so they're also held to `VERIFY_RUNS_ENV_MAX_BYTES` together.
 */
export const VERIFY_RUNS_DEPLOY_LIMITS = { repos: 50, hosts: 20 } as const;

/**
 * The most bytes `VERIFY_RUNS_ENV`'s value may take, as `verifyRunsEnv` writes it: the names
 * joined by commas, with a semicolon between the lists. That's each name plus one byte, less one
 * when there are hosts (the last host has nothing after it; the last repository has `;`).
 * What's left of the conversation Lambda's 4 KB holds its other variables, with room to spare.
 */
export const VERIFY_RUNS_ENV_MAX_BYTES = 1536;

const repoName = z
  .string()
  .regex(REPO_FULL_NAME, "use a repository as owner/name, such as acme/web")
  .refine((repo) => !/\/\.{1,2}$/.test(repo), "use a repository as owner/name, such as acme/web");

/**
 * `verify` in lgtmoose.config.ts: whether this deployment runs verify runs at all, for which
 * repositories, and which egress hosts their environments may be given. Left out, or with
 * `enabled: false`, nothing about verify runs exists: `@lgtmoose verify` answers that they're off.
 */
export const verifyRunsDeploySchema = z
  .object({
    enabled: z
      .boolean()
      .default(false)
      .describe(
        "true: repositories in repos may start verify runs, which start a pull request's own code with a named environment. Off by default.",
      ),
    repos: z
      .array(repoName)
      .max(VERIFY_RUNS_DEPLOY_LIMITS.repos)
      .default([])
      .describe(
        "Repositories, as owner/name, that may start verify runs: at most 50. Each repository's owner must be in allowedOrgs, and each must also have a verify: block on its base and default branches. Together with verify.hosts, at most 1536 bytes: each name plus one byte for its comma or semicolon, less one when there are hosts.",
      ),
    hosts: z
      .array(verifyHost)
      .max(VERIFY_RUNS_DEPLOY_LIMITS.hosts)
      .default([])
      .describe(
        "Egress hosts this deployment approves for verify environments: at most 20. A repository's verify.hosts must each be listed here. Exact hostnames; GitHub's are refused. On AWS, requests through the egress proxy to a same-region S3 bucket fail with 403 AccessDenied, because the proxy reaches S3 through the VPC's gateway endpoint, which allows only the deployment's artifact bucket and reads of ECR's image-layer bucket; the config doesn't reject such a host.",
      ),
  })
  .strict()
  .superRefine((verify, ctx) => {
    if (verify.enabled && verify.repos.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["repos"],
        message: "list at least one repository (owner/name) when verify runs are enabled",
      });
    }
    // Off, the Lambda isn't given them.
    const bytes = new TextEncoder().encode(verifyRunsEnv(verify)).length;
    if (verify.enabled && bytes > VERIFY_RUNS_ENV_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["repos"],
        message: `repos and hosts take ${bytes} bytes together (each name plus one byte for its comma or semicolon, less one when there are hosts), past ${VERIFY_RUNS_ENV_MAX_BYTES}: the conversation Lambda's environment holds 4 KB in all`,
      });
    }
  });

export type VerifyRunsDeployConfig = z.output<typeof verifyRunsDeploySchema>;

/** What the deployment allows when verify runs are on: the repositories and approved hosts. */
export interface VerifyRunsPolicy {
  /** `owner/name`, lowercased. */
  repos: readonly string[];
  hosts: readonly string[];
}

/** The deployment's verify-run policy, or undefined when verify runs are off (the default). */
export function verifyRunsPolicy(config: {
  verify?: VerifyRunsDeployConfig | undefined;
}): VerifyRunsPolicy | undefined {
  const verify = config.verify;
  if (verify?.enabled !== true) return undefined;
  return {
    repos: [...new Set(verify.repos.map((repo) => repo.toLowerCase()))],
    hosts: [...new Set(verify.hosts)],
  };
}

/**
 * A verify-run policy as an optional `verifyRuns` property: `{}` when verify runs are off, so
 * whatever takes it sees no key at all, rather than an undefined one.
 */
export function verifyRunsProp(policy: VerifyRunsPolicy | undefined): {
  verifyRuns?: VerifyRunsPolicy;
} {
  return policy === undefined ? {} : { verifyRuns: policy };
}

/** Whether the policy lists a repository (`owner/name`, any case). */
export function verifyRunsAllowRepo(policy: VerifyRunsPolicy, repo: string): boolean {
  return policy.repos.includes(repo.toLowerCase());
}

/**
 * The environment variable that carries the policy to the conversation Lambda. Set only when
 * verify runs are on, so a deployment with them off has the same environment as before.
 */
export const VERIFY_RUNS_ENV = "LGTMOOSE_VERIFY_RUNS";

/**
 * The policy as `VERIFY_RUNS_ENV`'s value, as compact as it reads back: the repositories, then
 * the hosts, each joined with commas, the two lists split by a semicolon, as
 * `acme/web,acme/api;api.staging.example.com`. Neither a repository nor a host has `,` or `;`.
 */
export function verifyRunsEnv(policy: Pick<VerifyRunsPolicy, "repos" | "hosts">): string {
  return `${policy.repos.join(",")};${policy.hosts.join(",")}`;
}

/**
 * `VERIFY_RUNS_ENV` read back: undefined when unset or empty (verify runs off). A value that
 * isn't a policy throws, so a broken deploy fails at start rather than being read as on or off.
 */
export function readVerifyRunsEnv(value: string | undefined): VerifyRunsPolicy | undefined {
  const text = value?.trim() ?? "";
  if (text === "") return undefined;
  const parts = text.split(";");
  const list = (part: string | undefined) =>
    part === undefined || part === "" ? [] : part.split(",");
  const result = z
    .object({ repos: z.array(repoName).min(1), hosts: z.array(verifyHost) })
    .safeParse({ repos: list(parts[0]), hosts: list(parts[1]) });
  if (parts.length !== 2 || !result.success) {
    throw new Error(
      `${VERIFY_RUNS_ENV} must be owner/name,...;host,... with at least one repository.`,
    );
  }
  return verifyRunsPolicy({ verify: { enabled: true, ...result.data } });
}

/** Hosts a ready URL may use without being listed: the app runs next to the check. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A registry host's part: letters (either case), digits and inner hyphens, as Docker's. */
const DOMAIN_PART = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
/** A repository path's part: lower-case alphanumerics joined by `.`, `_`, `__` or hyphens. */
const PATH_PART = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
/**
 * A registry: a host with a dot (`ghcr.io`), `localhost`, a bracketed IPv6 address (`[::1]`),
 * each with an optional port, or any host with a port (`registry:5000`). Without one of those,
 * Docker reads the first part as a path part.
 */
const DOMAIN = `(?:(?:${DOMAIN_PART}(?:\\.${DOMAIN_PART})+|localhost|\\[[A-Fa-f0-9:]+\\])(?::[0-9]+)?|${DOMAIN_PART}:[0-9]+)`;

/** The most characters an image's name (registry and path, without tag or digest) takes. */
export const IMAGE_NAME_MAX = 255;

/**
 * A container image reference by Docker's grammar, such as `ghcr.io/acme/web-verify:V1.0` or
 * one pinned by digest: an optional registry, lower-case path parts, then an optional tag
 * (`[A-Za-z0-9_.-]`, up to 128, not starting with `.` or `-`) and an optional sha256 digest.
 */
export const IMAGE_REFERENCE = new RegExp(
  `^(?:${DOMAIN}/)?${PATH_PART}(?:/${PATH_PART})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$`,
);

/** An image reference's name: without its digest and tag. */
function imageName(reference: string): string {
  const withoutDigest = reference.split("@")[0] ?? "";
  const tag = withoutDigest.lastIndexOf(":");
  return tag > withoutDigest.lastIndexOf("/") ? withoutDigest.slice(0, tag) : withoutDigest;
}

const readySchema = z.union([
  z
    .object({
      url: z
        .string()
        .max(2000)
        .regex(/^https?:\/\/\S+$/, "use an http(s) URL")
        .refine((url) => URL.canParse(url), "use an http(s) URL")
        .describe(
          "One form of ready: a health URL that answers 2xx once the app is up, such as http://localhost:3000/health. http or https. Its host must be localhost, 127.0.0.1, [::1] or one of verify.hosts: checked when .lgtmoose.yaml is read, not by this JSON Schema.",
        ),
    })
    .strict(),
  z
    .object({
      port: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .describe("The other form of ready: a port that accepts connections once the app is up."),
    })
    .strict(),
]);

/**
 * The `verify:` block of `.lgtmoose.yaml` (NIC-1319). It's read from the tip of the PR's base
 * branch only, never from the PR itself, so a PR can't turn verify runs on or change how its own
 * run works. Its shape follows what a run is given (`verifyRunSetup`): start commands or an
 * image, a ready check and its timeout, an environment name and hosts.
 */
export const verifyRunsRepoSchema = z
  .object({
    start: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(2000)
          // Also in the JSON Schema, which can't trim: not blank.
          .regex(/\S/, "a command isn't blank"),
      )
      .min(1)
      .max(20)
      .optional()
      .describe(
        "Commands that build and start the app, in order, in the runner, each not blank. Give start or image, not both.",
      ),
    image: z
      .string()
      // The name, the tag and the digest at their longest.
      .max(IMAGE_NAME_MAX + 1 + 128 + 72)
      .regex(IMAGE_REFERENCE, "use a container image reference, such as ghcr.io/acme/web-verify:1")
      .refine(
        (image) => imageName(image).length <= IMAGE_NAME_MAX,
        `an image's name, without its tag or digest, is at most ${IMAGE_NAME_MAX} characters`,
      )
      .optional()
      .describe(
        "A container image that starts the app, instead of start. Pin it by digest where you can.",
      ),
    ready: readySchema.describe(
      "How the runner knows the app is up: { url: <health URL> } or { port: <number> }, one of the two.",
    ),
    timeout_minutes: z
      .number()
      .int()
      .min(1)
      .max(60)
      .default(10)
      .describe(
        "How long the app may take to start and pass its ready check before the run is blocked.",
      ),
    environment: z
      .string()
      .regex(VERIFY_ENVIRONMENT_NAME, "environment names are lowercase words, like staging")
      .describe(
        "The named environment the run gets, stored by lgtmoose verify env set. A name, never a value. Test or staging credentials only.",
      ),
    hosts: z
      .array(verifyHost)
      .max(VERIFY_RUNS_DEPLOY_LIMITS.hosts)
      .default([])
      .describe(
        "Egress hosts the app needs. Each must also be approved in the deployment's verify.hosts. Exact hostnames; GitHub's are refused.",
      ),
    branches: z
      .array(
        z
          .string()
          .min(1)
          .max(255)
          .regex(/^[^\s~^:?*[\\]+$/, "branches are branch names, such as main"),
      )
      .min(1)
      .max(20)
      .describe("Base branches whose pull requests may start a verify run, such as [main]."),
    blocking: z
      .boolean()
      .default(false)
      .describe("true: a failed verify run blocks the merge. Off by default: results are advice."),
  })
  .strict()
  .superRefine((block, ctx) => {
    if (block.start === undefined && block.image === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "give start (a list of commands) or image: neither is set",
      });
    } else if (block.start !== undefined && block.image !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["image"],
        message: "give start or image, not both",
      });
    }
    if ("url" in block.ready && URL.canParse(block.ready.url)) {
      const host = new URL(block.ready.url).hostname;
      if (!LOOPBACK_HOSTS.has(host) && !block.hosts.includes(host)) {
        ctx.addIssue({
          code: "custom",
          path: ["ready", "url"],
          message: `the ready URL's host must be localhost or listed in hosts, not ${host}`,
        });
      }
    }
  });

export type VerifyRunsBlock = z.output<typeof verifyRunsRepoSchema>;

/**
 * What a verify run is given, from a base branch's `verify:` block: how the app starts, how it's
 * known to be ready and for how long to wait, the environment's name, and the egress hosts. The
 * runner (NIC-1320) takes this shape; `branches` and `blocking` decide whether and how a run
 * counts, so they aren't part of it.
 */
export interface VerifyRunSetup {
  start: { commands: string[] } | { image: string };
  ready: { url: string } | { port: number };
  readyTimeoutMinutes: number;
  environment: string;
  hosts: string[];
}

export function verifyRunSetup(block: VerifyRunsBlock): VerifyRunSetup {
  return {
    start:
      block.image === undefined ? { commands: [...(block.start ?? [])] } : { image: block.image },
    ready: "url" in block.ready ? { url: block.ready.url } : { port: block.ready.port },
    readyTimeoutMinutes: block.timeout_minutes,
    environment: block.environment,
    hosts: [...block.hosts],
  };
}

/** The repository's hosts the deployment hasn't approved. Empty when every one is. */
export function unapprovedVerifyHosts(
  block: Pick<VerifyRunsBlock, "hosts">,
  policy: VerifyRunsPolicy,
): string[] {
  return block.hosts.filter((host) => !policy.hosts.includes(host));
}

/** Whether a base branch is one the block lists. Exact, as git branch names are. */
export function verifyRunsAllowBranch(block: Pick<VerifyRunsBlock, "branches">, branch: string) {
  return block.branches.includes(branch);
}

/**
 * A stored verify environment's value: a JSON object of variable names to string values. Throws
 * when it isn't one, with a message that never quotes the value.
 */
export function parseVerifyEnvironmentValue(text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The stored verify environment isn't JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The stored verify environment isn't an object of variables.");
  }
  // No prototype: `__proto__`, `constructor` and `prototype` are variables like any other.
  const out = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(parsed)) {
    if (!VERIFY_VARIABLE_NAME.test(key) || typeof value !== "string") {
      throw new Error("The stored verify environment holds a variable that isn't NAME: string.");
    }
    out[key] = value;
  }
  return out;
}
