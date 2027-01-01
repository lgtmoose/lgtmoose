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

/**
 * The verify run task's Fargate size (NIC-1358): the CDK app sizes each run task by it, and the
 * control task prices a run's runner compute by it (NIC-1381).
 */
export const VERIFY_RUNNER_TASK_SIZE = { cpu: 2048, memoryMiB: 4096 } as const;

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
export const VERIFY_RUNS_DEPLOY_LIMITS = { repos: 50, hosts: 20, images: 10 } as const;

/**
 * The most bytes `VERIFY_RUNS_ENV`'s value may take, as `verifyRunsEnv` writes it: the names
 * joined by commas, with a semicolon between the lists. That's each name plus one byte, less one
 * when there are hosts (the last host has nothing after it; the last repository has `;`).
 * What's left of the conversation Lambda's 4 KB holds its other variables, with room to spare.
 */
export const VERIFY_RUNS_ENV_MAX_BYTES = 1536;

/**
 * The package registries a verify run's setup task may reach (NIC-1382), through its own setup
 * proxy: npm, PyPI, crates.io, the Go module proxy and checksum database, Maven Central,
 * RubyGems, Packagist and NuGet. Exact hostnames, as the proxy takes them. No OS package mirror:
 * setup runs as an unprivileged user on a read-only root filesystem, and only `/work` reaches the
 * run. A deployment adds hosts with `verify.setupHosts`.
 */
export const VERIFY_SETUP_REGISTRY_HOSTS = [
  // npm, and yarn's alias for it.
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  // PyPI: the index and its files.
  "pypi.org",
  "files.pythonhosted.org",
  // crates.io: the sparse index and the crates.
  "index.crates.io",
  "static.crates.io",
  // Go: the module proxy and the checksum database.
  "proxy.golang.org",
  "sum.golang.org",
  // Maven Central.
  "repo.maven.apache.org",
  "repo1.maven.org",
  // RubyGems.
  "rubygems.org",
  "index.rubygems.org",
  // Packagist's metadata. Most packages download from GitHub, which no verify host may be.
  "repo.packagist.org",
  // NuGet.
  "api.nuget.org",
] as const;

const repoName = z
  .string()
  .regex(REPO_FULL_NAME, "use a repository as owner/name, such as acme/web")
  .refine((repo) => !/\/\.{1,2}$/.test(repo), "use a repository as owner/name, such as acme/web");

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

/** A base image's name in `verify.images`, which a repository's `verify.image` names. */
export const VERIFY_IMAGE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** The registry `verify.images` pull from, through the deployment's ECR pull-through cache. */
export const VERIFY_IMAGE_REGISTRY = "public.ecr.aws";

const imageNameSchema = z
  .string()
  .regex(VERIFY_IMAGE_NAME, "base image names are lowercase words, like node24");

/**
 * One of `verify.images`: a base image the deployment approves, by a name repositories use and a
 * reference on ECR Public pinned by digest. Each gets its own runner task definition at deploy.
 */
const verifyImageSchema = z
  .object({
    name: imageNameSchema.describe(
      "The name a repository's verify.image uses, such as node24: lowercase letters, digits and hyphens, up to 32.",
    ),
    ref: z
      .string()
      // The name, the tag and the digest at their longest.
      .max(IMAGE_NAME_MAX + 1 + 128 + 72)
      .regex(
        IMAGE_REFERENCE,
        "use an image reference, such as public.ecr.aws/docker/library/node:24-slim@sha256:...",
      )
      .refine(
        (ref) => imageName(ref).startsWith(`${VERIFY_IMAGE_REGISTRY}/`),
        `use an image on ${VERIFY_IMAGE_REGISTRY}: the runner pulls it through the deployment's ECR pull-through cache`,
      )
      .refine((ref) => /@sha256:[0-9a-f]{64}$/.test(ref), "pin the image by digest: @sha256:...")
      .refine(
        (ref) => imageName(ref).length <= IMAGE_NAME_MAX,
        `an image's name, without its tag or digest, is at most ${IMAGE_NAME_MAX} characters`,
      )
      .describe(
        "The image on public.ecr.aws, pinned by digest, such as public.ecr.aws/docker/library/node:24-slim@sha256:.... It must have an arm64 variant and /bin/sh.",
      ),
  })
  .strict();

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
    images: z
      .array(verifyImageSchema)
      .max(VERIFY_RUNS_DEPLOY_LIMITS.images)
      .default([])
      .describe(
        "Base images a verify run's start commands may run in: at most 10, each a name and an image on public.ecr.aws pinned by digest. A repository's verify.image names one. Each gets its own runner task definition. At least one when verify runs are enabled.",
      ),
    setupHosts: z
      .array(verifyHost)
      .max(VERIFY_RUNS_DEPLOY_LIMITS.hosts)
      .default([])
      .describe(
        "Hosts the verify setup task may reach besides the built-in package registries (npm, PyPI, crates.io, the Go module proxy, Maven Central, RubyGems, Packagist and NuGet), such as a private registry: at most 20. Exact hostnames; GitHub's are refused. Only the setup proxy allows them, never the run.",
      ),
    // Optional, not a default, so a config without it is what it was before the key existed.
    allowAfterReview: z
      .boolean()
      .optional()
      .describe(
        "true: a repository's verify.trigger: after_review counts, so a clean review starts a verify run that nobody asked for. It runs code that perhaps no person has read, with the environment's credentials: use throwaway test accounts and a short hosts list. Left out or false: only @lgtmoose verify starts a run.",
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
    if (verify.enabled && verify.images.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["images"],
        message: "list at least one base image when verify runs are enabled",
      });
    }
    const seen = new Set<string>();
    verify.images.forEach((image, index) => {
      if (seen.has(image.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["images", index, "name"],
          message: `base image names are unique: ${image.name} is listed twice`,
        });
      }
      seen.add(image.name);
    });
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

/**
 * What the deployment allows when verify runs are on: the repositories, approved hosts and the
 * names of its base images (`verify.images`).
 */
export interface VerifyRunsPolicy {
  /** `owner/name`, lowercased. */
  repos: readonly string[];
  hosts: readonly string[];
  images: readonly string[];
  /** `verify.allowAfterReview` (NIC-1987), only when it's true. */
  allowAfterReview?: true;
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
    images: [...new Set(verify.images.map((image) => image.name))],
    ...(verify.allowAfterReview === true ? { allowAfterReview: true as const } : {}),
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

/**
 * What the setup proxy allows (NIC-1382): the built-in registries and `verify.setupHosts`,
 * sorted, without repeats.
 */
export function verifySetupHosts(verify: Pick<VerifyRunsDeployConfig, "setupHosts">): string[] {
  return [...new Set([...VERIFY_SETUP_REGISTRY_HOSTS, ...verify.setupHosts])].sort();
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
 * The variable that carries the base images' names to the conversation Lambda, joined by commas,
 * beside `VERIFY_RUNS_ENV`: set only when verify runs are on. Not counted in
 * `VERIFY_RUNS_ENV_MAX_BYTES`: at most 10 names of 32 characters.
 */
export const VERIFY_IMAGES_ENV = "LGTMOOSE_VERIFY_IMAGES";

/**
 * Set to `true` for the conversation Lambda only with `verify.allowAfterReview` (NIC-1987), so a
 * deployment without it has the same environment as before.
 */
export const VERIFY_AFTER_REVIEW_ENV = "LGTMOOSE_VERIFY_AFTER_REVIEW";

/**
 * `VERIFY_RUNS_ENV` read back: undefined when unset or empty (verify runs off). A value that
 * isn't a policy throws, so a broken deploy fails at start rather than being read as on or off.
 * `images` is `VERIFY_IMAGES_ENV`'s value: left out (the control task), the policy names none.
 * `afterReview` is `VERIFY_AFTER_REVIEW_ENV`'s: anything but `true` allows no automatic run.
 */
export function readVerifyRunsEnv(
  value: string | undefined,
  images?: string,
  afterReview?: string,
): VerifyRunsPolicy | undefined {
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
  const names = z.array(imageNameSchema).safeParse(list(images?.trim()));
  if (!names.success) throw new Error(`${VERIFY_IMAGES_ENV} must be name,...`);
  return {
    ...verifyRunsPolicy({
      verify: { enabled: true, ...result.data, images: [], setupHosts: [] },
    })!,
    images: [...new Set(names.data)],
    ...(afterReview?.trim() === "true" ? { allowAfterReview: true as const } : {}),
  };
}

/** Hosts a ready URL may use without being listed: the app runs next to the check. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const readySchema = z.union([
  z
    .object({
      url: z
        .string()
        .max(2000)
        .regex(/^https?:\/\/\S+$/, "use an http(s) URL")
        .refine((url) => URL.canParse(url), "use an http(s) URL")
        .describe(
          "One form of ready: a health URL that answers 2xx once the app is up, such as http://localhost:3000/health. http or https. Its host must be localhost, 127.0.0.1, [::1] or one of the hosts beside it: verify.hosts, or with verify.apps the app's own hosts. Checked when .lgtmoose.yaml is read, not by this JSON Schema.",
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

/** A `start` or `setup` command: not blank, at most 2000 characters. */
const commandSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  // Also in the JSON Schema, which can't trim: not blank.
  .regex(/\S/, "a command isn't blank");

/*
 * The keys a `verify:` block shares with `verify.apps` (NIC-1873). A single-app block and an
 * apps block describe the top-level keys they both take with the same words, so the reference
 * lists each once.
 */
const startField = z
  .array(commandSchema)
  .min(1)
  .max(20)
  .describe(
    "Commands that build and start the app, in order, each not blank. They run with /bin/sh in the base image that image names.",
  );

const MAX_SETUP_COMMANDS = 20;

/** What's wrong with a `setup`: a union's error replaces the list's own, so it says which command. */
function setupError(setup: unknown): string {
  if (!Array.isArray(setup)) return "use auto, or a list of commands";
  const notText = setup.findIndex((command) => typeof command !== "string");
  return notText === -1
    ? `use at most ${MAX_SETUP_COMMANDS} commands`
    : `command ${notText + 1} isn't text: put quotes around it, as YAML needs for one with ": " in it`;
}

/** `setup: auto` (NIC-1384), which prepare turns into one fixed command, or a list of commands. */
const setupField = z
  .union([z.literal("auto"), z.array(commandSchema).min(1).max(MAX_SETUP_COMMANDS)], {
    error: ({ input }) => setupError(input),
  })
  .optional()
  .describe(
    "Commands that install the app's dependencies, in order, each not blank: at most 20. Or auto: one fixed install command, picked by the one lockfile at the repository's root (pnpm-lock.yaml, package-lock.json, uv.lock, requirements.txt or go.sum). Before every run they run with /bin/sh in the base image, in a setup task of their own that reaches only the package registries and has no environment value. What they write to the checkout or the home directory reaches the run.",
  );

const imageField = imageNameSchema.describe(
  "The base image the start commands run in: the name of one of the deployment's verify.images, such as node24.",
);

const readyField = readySchema.describe(
  "How the runner knows the app is up: { url: <health URL> } or { port: <number> }, one of the two.",
);

const timeoutMinutes = z.number().int().min(1).max(60);
const TIMEOUT_DESCRIPTION =
  "How long the app may take to start and pass its ready check before the run is blocked.";

const environmentField = z
  .string()
  .regex(VERIFY_ENVIRONMENT_NAME, "environment names are lowercase words, like staging")
  .describe(
    "The named environment the run gets, stored by lgtmoose verify env set. A name, never a value. Test or staging credentials only.",
  );

const hostsField = z
  .array(verifyHost)
  .max(VERIFY_RUNS_DEPLOY_LIMITS.hosts)
  .default([])
  .describe(
    "Egress hosts the app needs. Each must also be approved in the deployment's verify.hosts. Exact hostnames; GitHub's are refused.",
  );

const branchesField = z
  .array(
    z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\s~^:?*[\\]+$/, "branches are branch names, such as main"),
  )
  .min(1)
  .max(20)
  .describe("Base branches whose pull requests may start a verify run, such as [main].");

/** What starts a repository's verify runs (`verify.trigger`, NIC-1987). */
export const VERIFY_TRIGGERS = ["command", "after_review"] as const;
export type VerifyTrigger = (typeof VERIFY_TRIGGERS)[number];

/**
 * Optional, not a default: a block without it parses as it did before the key existed, so the
 * config's hash, which says whether a full review still counts, stays the same.
 */
const triggerField = z
  .enum(VERIFY_TRIGGERS)
  .optional()
  .describe(
    "What starts a verify run. command (the default): only @lgtmoose verify. after_review: also a clean review, once for each head and app, when the deployment sets verify.allowAfterReview. Code that perhaps no person has read then runs with the environment's credentials. Read from the tip of the base branch, and the default branch must say after_review too. The pull request's author and whoever pushed its head must be people with write access.",
  );

/** Whether a block asks for a run after a clean review (NIC-1987). */
export function verifyRunsAfterReview(block: Pick<VerifyRunsBlock, "trigger">): boolean {
  return block.trigger === "after_review";
}

const BLOCKING_DESCRIPTION =
  "true: a failed verify run blocks the merge. Off by default: results are advice.";

/** Refuses a ready URL whose host is neither loopback nor one of the app's hosts. */
function checkReadyHost(
  app: { ready: { url: string } | { port: number }; hosts: readonly string[] },
  ctx: z.RefinementCtx,
  path: (string | number)[],
): void {
  if ("url" in app.ready && URL.canParse(app.ready.url)) {
    const host = new URL(app.ready.url).hostname;
    if (!LOOPBACK_HOSTS.has(host) && !app.hosts.includes(host)) {
      ctx.addIssue({
        code: "custom",
        path: [...path, "ready", "url"],
        // Never the host: these messages are shown on a pull request's own copy (NIC-2121).
        message: "the ready URL's host must be localhost or listed in hosts",
      });
    }
  }
}

/**
 * The `verify:` block of `.lgtmoose.yaml` for one app (NIC-1319). It's read from the tip of the
 * PR's base branch only, never from the PR itself, so a PR can't turn verify runs on or change
 * how its own run works. Its shape follows what a run is given (`verifyRunSetup`): the base
 * image, the start commands, a ready check and its timeout, an environment name and hosts.
 */
export const verifySingleAppSchema = z
  .object({
    start: startField,
    setup: setupField,
    image: imageField,
    ready: readyField,
    timeout_minutes: timeoutMinutes.default(10).describe(TIMEOUT_DESCRIPTION),
    environment: environmentField,
    hosts: hostsField,
    branches: branchesField,
    trigger: triggerField,
    blocking: z.boolean().default(false).describe(BLOCKING_DESCRIPTION),
  })
  .strict()
  .superRefine((block, ctx) => checkReadyHost(block, ctx, []));

/** An app's name in `verify.apps`: lowercase letters, digits and hyphens, up to 32. */
export const VERIFY_APP_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** Names `verify.apps` can't use: the `verify` command's own words. */
export const VERIFY_APP_RESERVED_NAMES: readonly string[] = ["plan", "all"];

/** The most apps a block lists, and the most paths an app has and characters a path takes. */
export const VERIFY_APPS_LIMITS = { apps: 10, paths: 20, pathLength: 200 } as const;

/**
 * Keys that belong to each app once a block uses `verify.apps`: at the top level they're refused,
 * with `verifyAppsTopLevelIssue` as the message.
 */
export const VERIFY_APPS_PER_APP_KEYS: readonly string[] = [
  "start",
  "ready",
  "environment",
  "hosts",
];

/** What a refused top-level key of an apps block reads as. */
export function verifyAppsTopLevelIssue(key: string): string {
  return `with verify.apps, ${key} goes on each app, not the top level: the top level takes only apps, branches, trigger, image, setup, timeout_minutes and blocking`;
}

const verifyAppSchema = z
  .object({
    name: z
      .string()
      .regex(VERIFY_APP_NAME, "app names are lowercase words, like web")
      .refine(
        (name) => !VERIFY_APP_RESERVED_NAMES.includes(name),
        "plan and all are reserved: give the app another name",
      )
      .describe(
        "The app's name: lowercase letters, digits and hyphens, up to 32, unique in the block. plan and all are reserved.",
      ),
    paths: z
      .array(z.string().min(1).max(VERIFY_APPS_LIMITS.pathLength).regex(/\S/, "a path isn't blank"))
      .min(1)
      .max(VERIFY_APPS_LIMITS.paths)
      .describe(
        "Globs for the files that belong to the app, such as apps/web/**: 1 to 20, each at most 200 characters.",
      ),
    start: startField,
    setup: setupField.describe(
      "This app's setup commands, in place of the top level's setup: 1 to 20, each not blank, or auto. auto looks at the repository's root, not the app's folder.",
    ),
    image: imageNameSchema
      .optional()
      .describe("This app's base image, in place of the top level's image."),
    ready: readyField,
    timeout_minutes: timeoutMinutes
      .optional()
      .describe("This app's ready timeout in minutes, in place of the top level's: 1 to 60."),
    environment: environmentField,
    hosts: hostsField,
    blocking: z.boolean().optional().describe("This app's blocking, in place of the top level's."),
  })
  .strict();

/**
 * The `verify:` block with `verify.apps` (NIC-1873): several apps in one repository, each with
 * its own paths, start commands, ready check, environment and hosts. The top level keeps
 * `branches` and `trigger`, for every app, and may set `image`, `setup`, `timeout_minutes` and
 * `blocking` as each app's defaults. `verifyApps` resolves them.
 */
export const verifyAppsBlockSchema = z
  .object({
    apps: z
      .array(verifyAppSchema)
      .min(1)
      .max(VERIFY_APPS_LIMITS.apps)
      .describe(
        "Several apps in one repository, each verified in a run of its own: at most 10. Each has its own name, paths, start, ready, environment and hosts, and may override image, setup, timeout_minutes and blocking, which the top level sets for every app. With apps, the top level takes no start, ready, environment or hosts. @lgtmoose verify starts a run for each app whose paths the pull request changes, and @lgtmoose verify <app> starts one app's run.",
      ),
    image: imageField.optional(),
    setup: setupField,
    timeout_minutes: timeoutMinutes.default(10).describe(TIMEOUT_DESCRIPTION),
    branches: branchesField,
    trigger: triggerField,
    blocking: z.boolean().default(false).describe(BLOCKING_DESCRIPTION),
  })
  .strict()
  .superRefine((block, ctx) => {
    const seen = new Set<string>();
    block.apps.forEach((app, index) => {
      if (seen.has(app.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["apps", index, "name"],
          message: "app names are unique",
        });
      }
      seen.add(app.name);
      if (app.image === undefined && block.image === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["apps", index, "image"],
          message: "set image on the app or at the top level of verify",
        });
      }
      checkReadyHost(app, ctx, ["apps", index]);
    });
  });

/**
 * A `verify:` block: one app (`verifySingleAppSchema`) or several (`verifyAppsBlockSchema`), never
 * both. A block with `apps` is read only as the second, and one without as the first.
 */
export const verifyRunsRepoSchema = z.union([verifySingleAppSchema, verifyAppsBlockSchema]);

export type VerifySingleAppBlock = z.output<typeof verifySingleAppSchema>;
export type VerifyAppsBlock = z.output<typeof verifyAppsBlockSchema>;
export type VerifyRunsBlock = z.output<typeof verifyRunsRepoSchema>;

/**
 * The schema a raw `verify:` block is read with: the apps form when it has an `apps` key, else
 * the single-app form. So an invalid block's issues are its own form's, as before apps existed.
 */
export function verifyRunsBlockSchema(
  raw: unknown,
): typeof verifySingleAppSchema | typeof verifyAppsBlockSchema {
  return typeof raw === "object" && raw !== null && Object.hasOwn(raw, "apps")
    ? verifyAppsBlockSchema
    : verifySingleAppSchema;
}

/** Whether a block uses `verify.apps`. */
export function usesVerifyApps(block: VerifyRunsBlock): block is VerifyAppsBlock {
  return "apps" in block;
}

/**
 * What a verify run is given, from a base branch's `verify:` block: the base image and the
 * commands that start the app in it, how it's
 * known to be ready and for how long to wait, the environment's name, and the egress hosts. The
 * runner (NIC-1320) takes this shape; `branches` and `blocking` decide whether and how a run
 * counts, so they aren't part of it.
 */
export interface VerifyRunSetup {
  /** The name of the base image the commands run in (one of `verify.images`). */
  image: string;
  /**
   * `verify.setup`: commands the setup task runs before the run (NIC-1382), or `auto`, which
   * prepare turns into one from the head's lockfile (NIC-1384). Left out: none.
   */
  setup?: { commands: string[] | "auto" };
  start: { commands: string[] };
  ready: { url: string } | { port: number };
  readyTimeoutMinutes: number;
  environment: string;
  hosts: string[];
}

/** One app as a run would be set up for it: a single-app block's keys, without `branches` and `trigger`. */
export type VerifyAppConfig = Omit<VerifySingleAppBlock, "branches" | "trigger">;

/**
 * An app from `verifyApps`, with the top level's defaults applied: its name and paths, and what
 * its run is given.
 */
export interface VerifyApp extends VerifyAppConfig {
  /** The app's name; `""` for a single-app block's one app. */
  name: string;
  /** Globs for the app's files; `["**"]` for a single-app block's one app. */
  paths: string[];
}

/**
 * A block's apps, resolved (NIC-1873): each app of `verify.apps` with the top level's `image`,
 * `setup`, `timeout_minutes` and `blocking` where it sets none of its own. A single-app block is
 * one app, named `""`, whose paths are `["**"]`, so code that takes apps takes either form.
 */
export function verifyApps(block: VerifyRunsBlock): VerifyApp[] {
  if (!usesVerifyApps(block)) {
    return [{ name: "", paths: ["**"], ...copyApp(block) }];
  }
  return block.apps.map((app) => {
    const image = app.image ?? block.image;
    // The schema refuses an app with neither.
    if (image === undefined) throw new Error(`verify.apps ${app.name} has no image`);
    const setup = app.setup ?? block.setup;
    return {
      name: app.name,
      paths: [...app.paths],
      ...copyApp({
        image,
        ...(setup === undefined ? {} : { setup }),
        start: app.start,
        ready: app.ready,
        timeout_minutes: app.timeout_minutes ?? block.timeout_minutes,
        environment: app.environment,
        hosts: app.hosts,
        blocking: app.blocking ?? block.blocking,
      }),
    };
  });
}

function copySetup(setup: readonly string[] | "auto"): string[] | "auto" {
  return setup === "auto" ? setup : [...setup];
}

/** An app's keys, with lists and the ready check copied. */
function copyApp(app: VerifyAppConfig): VerifyAppConfig {
  return {
    image: app.image,
    ...(app.setup === undefined ? {} : { setup: copySetup(app.setup) }),
    start: [...app.start],
    ready: "url" in app.ready ? { url: app.ready.url } : { port: app.ready.port },
    timeout_minutes: app.timeout_minutes,
    environment: app.environment,
    hosts: [...app.hosts],
    blocking: app.blocking,
  };
}

export function verifyRunSetup(block: VerifyAppConfig): VerifyRunSetup {
  return {
    image: block.image,
    ...(block.setup === undefined ? {} : { setup: { commands: copySetup(block.setup) } }),
    start: { commands: [...block.start] },
    ready: "url" in block.ready ? { url: block.ready.url } : { port: block.ready.port },
    readyTimeoutMinutes: block.timeout_minutes,
    environment: block.environment,
    hosts: [...block.hosts],
  };
}

/**
 * An app's hosts the deployment hasn't approved. Empty when every one is. With `verify.apps`,
 * ask for each app from `verifyApps`.
 */
export function unapprovedVerifyHosts(
  app: { hosts: readonly string[] },
  policy: VerifyRunsPolicy,
): string[] {
  return app.hosts.filter((host) => !policy.hosts.includes(host));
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
