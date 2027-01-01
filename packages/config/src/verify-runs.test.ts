import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDeployConfig, type DeployConfigInput } from "./deploy.js";
import { egressAllowlist } from "./egress.js";
import { jsonSchemas } from "./json-schema.js";
import { configReferenceMarkdown } from "./reference.js";
import { ConfigError } from "./errors.js";
import { parseRepoConfigYaml, parseVerifyRunsBlock } from "./repo.js";
import {
  SECRET_NAMES,
  VERIFY_SECRET_PREFIX,
  verifyEnvironmentPrefix,
  verifySecretFile,
} from "./secrets.js";
import {
  parseVerifyEnvironmentValue,
  IMAGE_REFERENCE,
  VERIFY_RUNS_DEPLOY_LIMITS,
  VERIFY_RUNS_ENV_MAX_BYTES,
  VERIFY_SETUP_REGISTRY_HOSTS,
  readVerifyRunsEnv,
  unapprovedVerifyHosts,
  verifyAppsBlockSchema,
  verifyRunSetup,
  verifyRunsAfterReview,
  verifyRunsAllowBranch,
  verifyRunsAllowRepo,
  verifyRunsEnv,
  verifyRunsPolicy,
  verifyRunsProp,
  verifySetupHosts,
  usesVerifyApps,
  verifyApps,
  type VerifySingleAppBlock,
} from "./verify-runs.js";

const minimal = {
  allowedOrgs: ["acme"],
  providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
} satisfies DeployConfigInput;

function deployIssues(input: unknown) {
  try {
    parseDeployConfig(input);
  } catch (error) {
    if (error instanceof ConfigError) return error.issues;
    throw error;
  }
  throw new Error("expected parseDeployConfig to throw");
}

/** As much of a JSON Schema as these tests read. */
interface SchemaNode {
  properties?: Record<string, SchemaNode>;
  anyOf?: SchemaNode[];
  items?: SchemaNode;
  pattern?: string;
  description?: string;
}

/** The deploy config's issues; none when it parses. */
function configIssues(input: unknown) {
  try {
    parseDeployConfig(input);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.issues;
    throw error;
  }
}

/** A single-app block, as `verifyRunSetup` takes it. */
function singleBlock(text: string): VerifySingleAppBlock {
  const block = parseVerifyRunsBlock(text);
  if (block === undefined || usesVerifyApps(block)) throw new Error("no single-app block");
  return block;
}

function blockIssues(text: string) {
  try {
    parseVerifyRunsBlock(text);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error.issues.map(({ path, message }) => ({ path, message }));
    }
    throw error;
  }
  throw new Error("expected parseVerifyRunsBlock to throw");
}

const NODE = `public.ecr.aws/docker/library/node:24-slim@sha256:${"a".repeat(64)}`;
const PYTHON = `public.ecr.aws/docker/library/python@sha256:${"b".repeat(64)}`;
/** One base image, as a deployment with verify runs on lists at least one. */
const IMAGES = [{ name: "node24", ref: NODE }];

const BLOCK = `
verify:
  image: node24
  start:
    - pnpm install --frozen-lockfile
    - pnpm dev
  ready:
    url: http://localhost:3000/health
  timeout_minutes: 5
  environment: staging
  hosts: [api.staging.example.com]
  branches: [main]
`;

describe("verify in lgtmoose.config.ts", () => {
  it("is off by default: nothing is added to the parsed config, and there's no policy", () => {
    const config = parseDeployConfig(minimal);
    expect(config.verify).toBeUndefined();
    expect("verify" in config).toBe(false);
    expect(verifyRunsPolicy(config)).toBeUndefined();
    // The review sandbox's egress is the same as before.
    expect(egressAllowlist(config)).toEqual(
      egressAllowlist(
        parseDeployConfig({
          ...minimal,
          verify: { enabled: true, repos: ["acme/web"], images: IMAGES },
        }),
      ),
    );
  });

  it("gives a verifyRuns property only when there's a policy", () => {
    expect(verifyRunsProp(undefined)).toEqual({});
    expect("verifyRuns" in verifyRunsProp(undefined)).toBe(false);
    const policy = { repos: ["acme/web"], hosts: [], images: ["node24"] };
    expect(verifyRunsProp(policy)).toEqual({ verifyRuns: policy });
  });

  it("is off with enabled: false, whatever it lists", () => {
    const config = parseDeployConfig({
      ...minimal,
      verify: { enabled: false, repos: ["acme/web"], hosts: ["api.example.com"] },
    });
    expect(verifyRunsPolicy(config)).toBeUndefined();
  });

  it("gives the listed repositories, lowercased, the approved hosts and base images when on", () => {
    const config = parseDeployConfig({
      ...minimal,
      verify: {
        enabled: true,
        repos: ["Acme/Web", "acme/web"],
        hosts: ["api.example.com"],
        images: [...IMAGES, { name: "python312", ref: PYTHON }],
      },
    });
    const policy = verifyRunsPolicy(config);
    expect(policy).toEqual({
      repos: ["acme/web"],
      hosts: ["api.example.com"],
      images: ["node24", "python312"],
    });
    expect(policy !== undefined && verifyRunsAllowRepo(policy, "ACME/web")).toBe(true);
    expect(policy !== undefined && verifyRunsAllowRepo(policy, "acme/api")).toBe(false);
  });

  it("wants at least one repository and one base image when on", () => {
    expect(deployIssues({ ...minimal, verify: { enabled: true } })).toEqual([
      expect.objectContaining({ path: "verify.repos" }),
      {
        path: "verify.images",
        message: "list at least one base image when verify runs are enabled",
      },
    ]);
  });

  it("takes base images on ECR Public pinned by digest, under unique names", () => {
    const issuesOf = (images: unknown) =>
      configIssues({ ...minimal, verify: { enabled: true, repos: ["acme/web"], images } });
    expect(issuesOf([...IMAGES, { name: "python312", ref: PYTHON }])).toEqual([]);
    for (const [ref, message] of [
      [
        `ghcr.io/acme/node@sha256:${"a".repeat(64)}`,
        "use an image on public.ecr.aws: the runner pulls it through the deployment's ECR pull-through cache",
      ],
      [
        `docker.io/library/node@sha256:${"a".repeat(64)}`,
        expect.stringMatching(/public\.ecr\.aws/),
      ],
      ["public.ecr.aws/docker/library/node:24", "pin the image by digest: @sha256:..."],
      [
        `public.ecr.aws/Docker/node@sha256:${"a".repeat(64)}`,
        expect.stringMatching(/use an image reference/),
      ],
    ] as const) {
      expect(issuesOf([{ name: "node24", ref }]), ref).toEqual([
        { path: "verify.images[0].ref", message },
      ]);
    }
    expect(issuesOf([{ name: "Node 24", ref: NODE }])).toEqual([
      {
        path: "verify.images[0].name",
        message: "base image names are lowercase words, like node24",
      },
    ]);
    expect(issuesOf([...IMAGES, { name: "node24", ref: PYTHON }])).toEqual([
      {
        path: "verify.images[1].name",
        message: "base image names are unique: node24 is listed twice",
      },
    ]);
    expect(
      issuesOf(Array.from({ length: 11 }, (_, i) => ({ name: `image${i}`, ref: NODE }))).map(
        (issue) => issue.path,
      ),
    ).toEqual(["verify.images"]);
    expect(issuesOf([{ name: "node24", ref: NODE, platform: "amd64" }])).toEqual([
      { path: "verify.images[0]", message: 'Unrecognized key: "platform"' },
    ]);
  });

  it("refuses a repository outside allowedOrgs", () => {
    expect(
      deployIssues({ ...minimal, verify: { enabled: true, repos: ["other/web"], images: IMAGES } }),
    ).toEqual([{ path: "verify.repos[0]", message: "other/web isn't in allowedOrgs" }]);
  });

  it("takes a release's images when on, with the verify runner's digest", () => {
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    const digests = { control: digest("a"), sandbox: digest("b"), egressProxy: digest("c") };
    const release = (more: Record<string, string> = {}) => ({
      source: "release" as const,
      version: "0.1.0",
      digests: { ...digests, ...more },
    });
    const verify = { enabled: true, repos: ["acme/web"], images: IMAGES };
    expect(deployIssues({ ...minimal, images: release(), verify })).toEqual([
      {
        path: "images.digests.verifyRunner",
        message: "give the lgtmoose-verify-runner image's digest with verify runs enabled",
      },
    ]);
    expect(
      configIssues({ ...minimal, images: release({ verifyRunner: digest("d") }), verify }),
    ).toEqual([]);
    expect(configIssues({ ...minimal, images: release(), verify: { enabled: false } })).toEqual([]);
  });

  it("checks allowedOrgs only when verify runs are on", () => {
    expect(configIssues({ ...minimal, verify: { enabled: false, repos: ["other/web"] } })).toEqual(
      [],
    );
    expect(configIssues({ ...minimal, verify: { repos: ["other/web"] } })).toEqual([]);
  });

  it("refuses malformed repositories, GitHub's hosts, wildcards and unknown keys", () => {
    const issues = deployIssues({
      ...minimal,
      verify: {
        enabled: true,
        repos: ["acme", "acme/.."],
        hosts: ["api.github.com", "*.example.com"],
        images: IMAGES,
        secrets: {},
      },
    });
    expect(issues.map((issue) => issue.path).sort()).toEqual(
      ["verify", "verify.hosts[0]", "verify.hosts[1]", "verify.repos[0]", "verify.repos[1]"].sort(),
    );
  });

  it("carries the policy to the conversation Lambda and back", () => {
    const policy = { repos: ["acme/web"], hosts: ["api.example.com"], images: ["node24", "py"] };
    expect(readVerifyRunsEnv(verifyRunsEnv(policy), "node24,py")).toEqual(policy);
    // The control task isn't given the base images.
    expect(readVerifyRunsEnv(verifyRunsEnv(policy))).toEqual({ ...policy, images: [] });
    expect(() => readVerifyRunsEnv(verifyRunsEnv(policy), "Node 24")).toThrow(/must be name/);
    expect(readVerifyRunsEnv(undefined)).toBeUndefined();
    expect(readVerifyRunsEnv("  ")).toBeUndefined();
    expect(verifyRunsEnv({ repos: ["acme/web", "acme/api"], hosts: [] })).toBe(
      "acme/web,acme/api;",
    );
    expect(readVerifyRunsEnv("acme/web,acme/api;")).toEqual({
      repos: ["acme/web", "acme/api"],
      hosts: [],
      images: [],
    });
    expect(() => readVerifyRunsEnv("{")).toThrow(/must be/);
    expect(() => readVerifyRunsEnv(";api.example.com")).toThrow(/must be/);
    expect(() => readVerifyRunsEnv("acme/web;api.github.com")).toThrow(/must be/);
    expect(() => readVerifyRunsEnv("acme/web;a.example.com;b")).toThrow(/must be/);
  });

  it("works the docs' example of what fits out from the limits", () => {
    const bytes = (repoLength: number, hostLength: number) =>
      verifyRunsEnv({
        repos: Array.from({ length: VERIFY_RUNS_DEPLOY_LIMITS.repos }, () =>
          "r".repeat(repoLength),
        ),
        hosts: Array.from({ length: VERIFY_RUNS_DEPLOY_LIMITS.hosts }, () =>
          "h".repeat(hostLength),
        ),
      }).length;
    expect(bytes(18, 26)).toBe(1489);
    expect(bytes(18, 26)).toBeLessThanOrEqual(VERIFY_RUNS_ENV_MAX_BYTES);
    expect(bytes(20, 25)).toBe(1569);
    expect(bytes(20, 25)).toBeGreaterThan(VERIFY_RUNS_ENV_MAX_BYTES);
    expect("acme/web-dashboard".length).toBe(18);
    expect("api-01.staging.example.com".length).toBe(26);
    const docs = readFileSync(new URL("../../../docs/verify.md", import.meta.url), "utf8");
    expect(docs).toContain(
      "fit: 50 × 19 + 20 × 27 − 1 = 1489 bytes. Fifty of 20 characters and twenty of 25 don't: 50 × 21 + 20 × 26 − 1 = 1569 bytes.",
    );
    expect(docs).toContain("each name plus one byte, less one when there are hosts");
    expect(docs).toContain(`at most ${VERIFY_RUNS_ENV_MAX_BYTES} bytes`);
    // The limit holds with or without hosts, as the schema says.
    const deploy = jsonSchemas()["lgtmoose.config.schema.json"] as SchemaNode;
    expect(deploy.properties?.verify?.properties?.repos?.description).toContain(
      `Together with verify.hosts, at most ${VERIFY_RUNS_ENV_MAX_BYTES} bytes`,
    );
  });

  it("counts the policy's bytes as the documented rule does", () => {
    // Each name plus one byte, less one when there are hosts: what verifyRunsEnv writes.
    const rule = (repos: string[], hosts: string[]) =>
      [...repos, ...hosts].reduce((sum, name) => sum + name.length + 1, 0) -
      (hosts.length > 0 ? 1 : 0);
    for (const [repos, hosts] of [
      [["acme/web"], []],
      [["acme/web"], ["a.example.com"]],
      [
        ["acme/web", "acme/api"],
        ["a.example.com", "b.example.com", "c.example.com"],
      ],
    ] as const) {
      expect(verifyRunsEnv({ repos, hosts }).length).toBe(rule([...repos], [...hosts]));
    }
  });

  it("holds repos and hosts to what fits the conversation Lambda's environment", () => {
    const repo = (i: number) => `acme/${"w".repeat(10)}-${String(i).padStart(2, "0")}`;
    const host = (i: number) => `h${String(i).padStart(2, "0")}.${"x".repeat(10)}.example.com`;
    const issuesOf = (repos: string[], hosts: string[], enabled = true) =>
      configIssues({ ...minimal, verify: { enabled, repos, hosts, images: IMAGES } });
    // The most of each, at the most bytes the variable may take, passes.
    const repos = Array.from({ length: VERIFY_RUNS_DEPLOY_LIMITS.repos }, (_, i) => repo(i));
    const hosts = Array.from({ length: VERIFY_RUNS_DEPLOY_LIMITS.hosts }, (_, i) => host(i));
    expect(verifyRunsEnv({ repos, hosts }).length).toBeLessThanOrEqual(VERIFY_RUNS_ENV_MAX_BYTES);
    expect(issuesOf(repos, hosts)).toEqual([]);
    // One more of either is refused by count.
    expect(issuesOf([...repos, repo(99)], hosts).map((issue) => issue.path)).toEqual([
      "verify.repos",
    ]);
    expect(issuesOf(repos, [...hosts, host(99)]).map((issue) => issue.path)).toEqual([
      "verify.hosts",
    ]);
    // Longer names past the byte budget are refused, naming it; off, they aren't given.
    const long = repos.map((name) => `${name}${"y".repeat(20)}`);
    expect(issuesOf(long, hosts).map((issue) => issue.message)).toEqual([
      expect.stringMatching(
        /take \d+ bytes together \(each name plus one byte for its comma or semicolon, less one when there are hosts\), past 1536/,
      ),
    ]);
    expect(issuesOf(long, hosts, false)).toEqual([]);
  });
});

describe("automatic verify runs (NIC-1987)", () => {
  const verify = {
    enabled: true,
    repos: ["acme/web"],
    images: [
      { name: "node24", ref: `public.ecr.aws/docker/library/node@sha256:${"a".repeat(64)}` },
    ],
  };
  const policy = (allow: object) =>
    verifyRunsPolicy(parseDeployConfig({ ...minimal, verify: { ...verify, ...allow } }));

  it("adds allowAfterReview to the policy only when it's true", () => {
    for (const allow of [{}, { allowAfterReview: false }]) {
      expect(policy(allow)).not.toHaveProperty("allowAfterReview");
    }
    expect(policy({ allowAfterReview: true })).toMatchObject({ allowAfterReview: true });
    expect(policy({ enabled: false, allowAfterReview: true })).toBeUndefined();
    expect(parseDeployConfig({ ...minimal, verify }).verify).not.toHaveProperty("allowAfterReview");
  });

  it("reads it back for the conversation Lambda only as true", () => {
    for (const value of [undefined, "", "false", "1", "after_review"]) {
      expect(readVerifyRunsEnv("acme/web;", "node24", value)).not.toHaveProperty(
        "allowAfterReview",
      );
    }
    expect(readVerifyRunsEnv("acme/web;", "node24", "true")).toMatchObject({
      allowAfterReview: true,
    });
    // Never on by itself.
    expect(readVerifyRunsEnv("", "node24", "true")).toBeUndefined();
  });

  const single =
    "verify:\n  image: node24\n  start: [a]\n  ready: { port: 1 }\n  environment: qa\n  branches: [main]\n";
  const apps =
    "verify:\n  image: node24\n  branches: [main]\n  apps:\n    - { name: web, paths: [web/**], start: [a], ready: { port: 1 }, environment: qa }\n";

  it.each([single, apps])("reads verify.trigger from a block's top level: %j", (text) => {
    const plain = parseVerifyRunsBlock(text)!;
    // As it parsed before the key existed, so the config's hash stays the same.
    expect(plain).not.toHaveProperty("trigger");
    expect(verifyRunsAfterReview(plain)).toBe(false);
    const commanded = parseVerifyRunsBlock(`${text}  trigger: command\n`)!;
    expect(verifyRunsAfterReview(commanded)).toBe(false);
    const automatic = parseVerifyRunsBlock(`${text}  trigger: after_review\n`)!;
    expect(verifyRunsAfterReview(automatic)).toBe(true);
    // It's about when runs start, so it's no part of what a run is given.
    expect(verifyApps(automatic)).toEqual(verifyApps(plain));
    expect(blockIssues(`${text}  trigger: always\n`)).toEqual([
      expect.objectContaining({ path: "verify.trigger" }),
    ]);
  });

  it("refuses a trigger on an app", () => {
    const text = apps.replace("name: web,", "name: web, trigger: after_review,");
    expect(blockIssues(text)).toEqual([
      expect.objectContaining({ path: "verify.apps[0].trigger" }),
    ]);
  });
});

describe("verify.setupHosts in lgtmoose.config.ts (NIC-1382)", () => {
  it("lists the package registries as exact hostnames, and no OS package mirror or GitHub host", () => {
    expect(VERIFY_SETUP_REGISTRY_HOSTS).toEqual(
      expect.arrayContaining([
        "registry.npmjs.org",
        "pypi.org",
        "files.pythonhosted.org",
        "index.crates.io",
        "static.crates.io",
        "proxy.golang.org",
        "sum.golang.org",
        "repo.maven.apache.org",
        "rubygems.org",
        "repo.packagist.org",
        "api.nuget.org",
      ]),
    );
    expect(new Set(VERIFY_SETUP_REGISTRY_HOSTS).size).toBe(VERIFY_SETUP_REGISTRY_HOSTS.length);
    for (const host of VERIFY_SETUP_REGISTRY_HOSTS) {
      expect(host).toMatch(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/);
      expect(host).not.toMatch(/github|debian|ubuntu|alpinelinux/);
    }
  });

  it("is empty by default, and adds hosts to the registries, sorted, without repeats", () => {
    const parsed = parseDeployConfig({
      ...minimal,
      verify: { enabled: true, repos: ["acme/web"], images: IMAGES },
    });
    expect(parsed.verify?.setupHosts).toEqual([]);
    expect(verifySetupHosts({ setupHosts: [] })).toEqual([...VERIFY_SETUP_REGISTRY_HOSTS].sort());
    expect(
      verifySetupHosts({ setupHosts: ["npm.internal.example.com", "registry.npmjs.org"] }),
    ).toEqual([...VERIFY_SETUP_REGISTRY_HOSTS, "npm.internal.example.com"].sort());
  });

  it("refuses GitHub's hosts, wildcards and more than 20, and never reaches the run's policy", () => {
    const issuesOf = (setupHosts: string[]) =>
      configIssues({
        ...minimal,
        verify: { enabled: true, repos: ["acme/web"], images: IMAGES, setupHosts },
      }).map((issue) => issue.path);
    expect(issuesOf(["codeload.github.com", "*.example.com", "Registry.Example.com"])).toEqual([
      "verify.setupHosts[0]",
      "verify.setupHosts[1]",
      "verify.setupHosts[2]",
    ]);
    const many = Array.from({ length: 21 }, (_, i) => `r${i}.example.com`);
    expect(issuesOf(many)).toEqual(["verify.setupHosts"]);
    expect(issuesOf(many.slice(1))).toEqual([]);
    // The run's hosts, and what the conversation Lambda gets, are as they were.
    const config = parseDeployConfig({
      ...minimal,
      verify: {
        enabled: true,
        repos: ["acme/web"],
        images: IMAGES,
        setupHosts: ["npm.internal.example.com"],
      },
    });
    expect(verifyRunsPolicy(config)?.hosts).toEqual([]);
  });
});

describe("verify: in .lgtmoose.yaml", () => {
  it("is left out by default", () => {
    expect(parseRepoConfigYaml("").verify).toBeUndefined();
    expect(parseVerifyRunsBlock("rulepacks: [generic]")).toBeUndefined();
    expect(parseVerifyRunsBlock(undefined)).toBeUndefined();
  });

  it("reads start commands, a ready URL, the timeout, environment, hosts and branches", () => {
    const block = parseVerifyRunsBlock(BLOCK);
    expect(block).toEqual({
      image: "node24",
      start: ["pnpm install --frozen-lockfile", "pnpm dev"],
      ready: { url: "http://localhost:3000/health" },
      timeout_minutes: 5,
      environment: "staging",
      hosts: ["api.staging.example.com"],
      branches: ["main"],
      blocking: false,
    });
    expect(parseRepoConfigYaml(BLOCK).verify).toEqual(block);
  });

  it("maps onto what a run is given", () => {
    const block = singleBlock(BLOCK);
    expect(verifyRunSetup(block)).toEqual({
      image: "node24",
      start: { commands: ["pnpm install --frozen-lockfile", "pnpm dev"] },
      ready: { url: "http://localhost:3000/health" },
      readyTimeoutMinutes: 5,
      environment: "staging",
      hosts: ["api.staging.example.com"],
    });
    const image = singleBlock(
      "verify:\n  image: python312\n  start: [python -m app]\n  ready: { port: 8080 }\n  environment: qa\n  branches: [main, release]\n  blocking: true\n",
    );
    expect(verifyRunSetup(image)).toEqual({
      image: "python312",
      start: { commands: ["python -m app"] },
      ready: { port: 8080 },
      readyTimeoutMinutes: 10,
      environment: "qa",
      hosts: [],
    });
    expect(image.blocking).toBe(true);
    expect(verifyRunsAllowBranch(image, "release")).toBe(true);
    expect(verifyRunsAllowBranch(image, "Release")).toBe(false);
  });

  it("wants both start and the base image start runs in, named, not an image reference", () => {
    const base = "  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n";
    expect(blockIssues(`verify:\n${base}`).map((issue) => issue.path)).toEqual([
      "verify.start",
      "verify.image",
    ]);
    expect(blockIssues(`verify:\n  image: node24\n${base}`).map((issue) => issue.path)).toEqual([
      "verify.start",
    ]);
    expect(blockIssues(`verify:\n  start: [a]\n${base}`).map((issue) => issue.path)).toEqual([
      "verify.image",
    ]);
    expect(blockIssues(`verify:\n  start: [a]\n  image: ghcr.io/acme/x:1\n${base}`)).toEqual([
      { path: "verify.image", message: "base image names are lowercase words, like node24" },
    ]);
  });

  it("names an unknown key by its own path, and keeps zod's message for the block itself", () => {
    const base =
      "  image: node24\n  start: [a]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n";
    expect(blockIssues(`verify:\n${base}  env: { A: b }\n  secrets: x\n`)).toEqual([
      { path: "verify.env", message: "unknown key" },
      { path: "verify.secrets", message: "unknown key" },
    ]);
    expect(
      blockIssues(
        `verify:\n${base.replace("ready: { port: 3000 }", "ready: { port: 3000, path: /x }")}`,
      ),
    ).toEqual([{ path: "verify.ready.path", message: "unknown key" }]);
    expect(blockIssues("verify: on\n")).toEqual([
      { path: "verify", message: expect.stringMatching(/expected object/) },
    ]);
  });

  it("refuses a value where an environment name goes, and other bad keys", () => {
    const issues = blockIssues(
      "verify:\n  image: node24\n  start: [a]\n  ready: { port: 0 }\n  environment: DATABASE_URL=postgres://x\n  branches: []\n  hosts: [github.com]\n  env: { A: b }\n",
    );
    expect(issues.map((issue) => issue.path).sort()).toEqual(
      [
        "verify.env",
        "verify.branches",
        "verify.environment",
        "verify.hosts[0]",
        "verify.ready.port",
      ].sort(),
    );
  });

  it("reads image references by Docker's grammar: tags with upper case, lower-case paths", () => {
    const digest = `@sha256:${"a".repeat(64)}`;
    for (const image of [
      "ghcr.io/acme/web-verify:V1.0",
      "acme/web:RC1",
      "web:latest_Build-7",
      "localhost:5000/acme/web:1",
      `ghcr.io/acme/web${digest}`,
      `ghcr.io/acme/web:V2${digest}`,
      // Upper case in the registry host, as Docker allows; a host with only a port.
      "GHCR.IO/acme/web:1",
      "Registry.Example.com:5000/acme/web",
      "registry:5000/web",
      // A bracketed IPv6 host, with or without a port.
      "[::1]:5000/acme/web:1",
      "[fe80::1]/web",
      // Path parts joined by `.`, `_`, `__` or hyphens.
      "acme/a__b",
      "acme/a---b",
      "acme/a.b_c",
      // A name at its longest, with a long tag.
      `acme/${"w".repeat(250)}:${"t".repeat(128)}`,
    ]) {
      expect(new RegExp(IMAGE_REFERENCE.source).test(image), image).toBe(true);
    }
    for (const image of [
      "ghcr.io/Acme/web:1",
      "Web:1",
      "acme/web:-1",
      "acme/web:.1",
      "acme/web:a b",
      "acme/web:1:2",
      "acme//web",
      `acme/web@sha256:${"A".repeat(64)}`,
      // Separators Docker doesn't take, and an upper-case first part with no dot or port.
      "acme/web-",
      "acme/web..x",
      "acme/a___b",
      "acme/-web",
      "Acme/web",
      "[::1/web",
      "[xyz]/web",
    ]) {
      expect(new RegExp(IMAGE_REFERENCE.source).test(image), image).toBe(false);
    }
    // A base image's name, without the tag, past 255.
    const ref = `public.ecr.aws/${"w".repeat(241)}:1${digest}`;
    expect(
      configIssues({
        ...minimal,
        verify: { enabled: true, repos: ["acme/web"], images: [{ name: "long", ref }] },
      }),
    ).toEqual([
      {
        path: "verify.images[0].ref",
        message: "an image's name, without its tag or digest, is at most 255 characters",
      },
    ]);
  });

  it("reads setup commands, trimmed, into what a run is given, and refuses blank or too many (NIC-1382)", () => {
    const block = singleBlock(
      "verify:\n  image: node24\n  setup: [' pnpm install --frozen-lockfile ']\n  start: [pnpm dev]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n",
    );
    expect(block.setup).toEqual(["pnpm install --frozen-lockfile"]);
    expect(verifyRunSetup(block).setup).toEqual({ commands: ["pnpm install --frozen-lockfile"] });
    // Left out: no setup, and no key at all in what a run is given.
    const without = singleBlock(BLOCK);
    expect("setup" in verifyRunSetup(without)).toBe(false);
    const issuesOf = (setup: string) => [
      ...new Set(
        blockIssues(
          `verify:\n  image: node24\n  setup: ${setup}\n  start: [pnpm dev]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n`,
        ).map((issue) => issue.path),
      ),
    ];
    expect(issuesOf('[a, "  "]')).toEqual(["verify.setup[1]"]);
    expect(issuesOf("[]")).toEqual(["verify.setup"]);
    expect(issuesOf(JSON.stringify(Array.from({ length: 21 }, () => "a")))).toEqual([
      "verify.setup",
    ]);
  });

  it("says what's wrong with a setup list, though auto is allowed too (NIC-1384)", () => {
    const issues = (setup: string) =>
      blockIssues(
        `verify:\n  image: node24\n  setup: ${setup}\n  start: [pnpm dev]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n`,
      );
    expect(issues("\n    - npm ci\n    - echo a: b")).toEqual([
      {
        path: "verify.setup",
        message: `command 2 isn't text: put quotes around it, as YAML needs for one with ": " in it`,
      },
    ]);
    expect(issues(`[${Array(21).fill("a").join(", ")}]`)).toEqual([
      { path: "verify.setup", message: "use at most 20 commands" },
    ]);
    expect(issues("npm ci")).toEqual([
      { path: "verify.setup", message: "use auto, or a list of commands" },
    ]);
  });

  it("takes setup: auto, for one app, the top level of apps and an app of its own (NIC-1384)", () => {
    const single = (setup: string) =>
      `verify:\n  image: node24\n  setup: ${setup}\n  start: [pnpm dev]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n`;
    expect(verifyRunSetup(singleBlock(single("auto"))).setup).toEqual({ commands: "auto" });
    // A list is never read as the keyword, and no other word is.
    expect(verifyRunSetup(singleBlock(single("[auto]"))).setup).toEqual({ commands: ["auto"] });
    for (const setup of ["Auto", "npm ci", "true", '""']) {
      expect(
        blockIssues(single(setup)).map((issue) => issue.path),
        setup,
      ).toEqual(["verify.setup"]);
    }

    const app = (setup?: string[] | "auto") => ({
      name: `app-${JSON.stringify(setup)?.length ?? 0}`,
      paths: ["**"],
      start: ["run"],
      ready: { port: 3000 },
      environment: "qa",
      ...(setup === undefined ? {} : { setup }),
    });
    const setups = (top: string[] | "auto", ...apps: (string[] | "auto" | undefined)[]) =>
      verifyApps(
        verifyAppsBlockSchema.parse({
          image: "node24",
          branches: ["main"],
          setup: top,
          apps: apps.map(app),
        }),
      ).map((each) => each.setup);
    expect(setups("auto", undefined, ["npm ci"])).toEqual(["auto", ["npm ci"]]);
    expect(setups(["npm ci"], undefined, "auto")).toEqual([["npm ci"], "auto"]);
  });

  it("refuses a blank start command", () => {
    const issues = blockIssues(
      'verify:\n  image: node24\n  start: [pnpm dev, "   "]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n',
    );
    expect([...new Set(issues.map((issue) => issue.path))]).toEqual(["verify.start[1]"]);
  });

  it("describes ready's two forms and start's non-blank commands in the JSON Schema and reference", () => {
    const verify = (jsonSchemas()["lgtmoose.repo.schema.json"] as SchemaNode).properties?.verify
      ?.anyOf?.[0];
    const ready = verify?.properties?.ready;
    const url = ready?.anyOf?.[0]?.properties?.url;
    expect(url?.pattern).toBeDefined();
    const urlPattern = new RegExp(url?.pattern ?? "", "u");
    expect(urlPattern.test("http://localhost:3000/health")).toBe(true);
    expect(urlPattern.test("ftp://localhost/health")).toBe(false);
    expect(url?.description).toMatch(/not by this JSON Schema/);
    expect(ready?.anyOf?.[1]?.properties?.port).toMatchObject({ minimum: 1, maximum: 65535 });
    const command = new RegExp(verify?.properties?.start?.items?.pattern ?? "", "u");
    expect(command.test("   ")).toBe(false);
    expect(command.test("pnpm dev")).toBe(true);
    const page = configReferenceMarkdown();
    expect(page).toContain("| `verify.ready` | one of the forms below |");
    expect(page).toContain("| `verify.ready.url` | string matching");
    expect(page).toContain("| `verify.ready.port` | integer, 1 to 65535 |");
  });

  it("refuses a ready URL on a host that isn't localhost or listed", () => {
    expect(
      blockIssues(
        "verify:\n  image: node24\n  start: [a]\n  ready: { url: https://example.org/health }\n  environment: qa\n  branches: [main]\n",
      ),
    ).toEqual([
      {
        path: "verify.ready.url",
        message: "the ready URL's host must be localhost or listed in hosts",
      },
    ]);
  });

  it("never fails the review when it's invalid: the rest of the config still reads", () => {
    const text = "rulepacks: [generic, security]\nverify:\n  environment: Prod\n";
    const config = parseRepoConfigYaml(text);
    expect(config.rulepacks).toEqual(["generic", "security"]);
    expect(config.verify).toBeUndefined();
    expect(() => parseVerifyRunsBlock(text)).toThrow(ConfigError);
  });

  it("is a different key from verify_plan", () => {
    const config = parseRepoConfigYaml("verify_plan: { enabled: true }\n");
    expect(config.verify_plan.enabled).toBe(true);
    expect(config.verify).toBeUndefined();
  });

  it("lists the hosts the deployment hasn't approved", () => {
    expect(
      unapprovedVerifyHosts(
        { hosts: ["a.example.com", "b.example.com"] },
        { repos: ["acme/web"], hosts: ["a.example.com"], images: [] },
      ),
    ).toEqual(["b.example.com"]);
  });
});

const APPS = `
verify:
  image: node24
  setup: [pnpm install --frozen-lockfile]
  timeout_minutes: 7
  branches: [main]
  apps:
    - name: web
      paths: ["apps/web/**", "packages/ui/**"]
      start: [pnpm --filter web dev]
      ready: { url: http://localhost:3000/health }
      environment: staging
      hosts: [api.staging.example.com]
    - name: api-2
      paths: ["apps/api/**"]
      image: python312
      setup: [pip install -r requirements.txt]
      start: [python -m api]
      ready: { port: 8080 }
      timeout_minutes: 15
      environment: qa
      blocking: true
`;

/** An app in the apps block, as YAML lines under `apps:`. */
function app(name: string, extra = ""): string {
  return `    - name: ${name}\n      paths: ["**"]\n      start: [a]\n      ready: { port: 3000 }\n      environment: qa\n${extra}`;
}

function appsBlock(apps: string, top = "  image: node24\n  branches: [main]\n"): string {
  return `verify:\n${top}  apps:\n${apps}`;
}

describe("verify.apps in .lgtmoose.yaml (NIC-1873)", () => {
  it("reads several apps, with the top level's defaults", () => {
    const block = parseVerifyRunsBlock(APPS);
    if (block === undefined || !usesVerifyApps(block)) throw new Error("no apps block");
    expect(block.apps.map((entry) => entry.name)).toEqual(["web", "api-2"]);
    expect(parseRepoConfigYaml(APPS).verify).toEqual(block);
    expect(verifyRunsAllowBranch(block, "main")).toBe(true);
    expect(verifyApps(block)).toEqual([
      {
        name: "web",
        paths: ["apps/web/**", "packages/ui/**"],
        image: "node24",
        setup: ["pnpm install --frozen-lockfile"],
        start: ["pnpm --filter web dev"],
        ready: { url: "http://localhost:3000/health" },
        timeout_minutes: 7,
        environment: "staging",
        hosts: ["api.staging.example.com"],
        blocking: false,
      },
      {
        name: "api-2",
        paths: ["apps/api/**"],
        image: "python312",
        setup: ["pip install -r requirements.txt"],
        start: ["python -m api"],
        ready: { port: 8080 },
        timeout_minutes: 15,
        environment: "qa",
        hosts: [],
        blocking: true,
      },
    ]);
    // Each app maps onto what a run is given.
    expect(verifyRunSetup(verifyApps(block)[1]!)).toEqual({
      image: "python312",
      setup: { commands: ["pip install -r requirements.txt"] },
      start: { commands: ["python -m api"] },
      ready: { port: 8080 },
      readyTimeoutMinutes: 15,
      environment: "qa",
      hosts: [],
    });
  });

  it("takes the top level's defaults where neither sets one: 10 minutes, not blocking, no setup", () => {
    const block = parseVerifyRunsBlock(appsBlock(app("web")));
    if (block === undefined) throw new Error("no block");
    const [only] = verifyApps(block);
    expect(only).toMatchObject({ image: "node24", timeout_minutes: 10, blocking: false });
    expect(only !== undefined && "setup" in only).toBe(false);
    // An app's image is enough without a top-level one.
    const own = parseVerifyRunsBlock(
      appsBlock(app("web", "      image: python312\n"), "  branches: [main]\n"),
    );
    if (own === undefined) throw new Error("no block");
    expect(verifyApps(own)[0]?.image).toBe("python312");
  });

  it('reads a single-app block as one app, named "", for every path', () => {
    const block = singleBlock(BLOCK);
    expect(usesVerifyApps(block)).toBe(false);
    expect(verifyApps(block)).toEqual([
      {
        name: "",
        paths: ["**"],
        image: "node24",
        start: ["pnpm install --frozen-lockfile", "pnpm dev"],
        ready: { url: "http://localhost:3000/health" },
        timeout_minutes: 5,
        environment: "staging",
        hosts: ["api.staging.example.com"],
        blocking: false,
      },
    ]);
    expect(verifyRunSetup(verifyApps(block)[0]!)).toEqual(verifyRunSetup(block));
  });

  it("refuses apps beside a top-level start, ready, environment or hosts, saying they go on each app", () => {
    const top =
      "  image: node24\n  branches: [main]\n  start: [a]\n  ready: { port: 1 }\n  environment: qa\n  hosts: [a.example.com]\n";
    expect(blockIssues(appsBlock(app("web"), top))).toEqual(
      ["start", "ready", "environment", "hosts"].map((key) => ({
        path: `verify.${key}`,
        message: `with verify.apps, ${key} goes on each app, not the top level: the top level takes only apps, branches, trigger, image, setup, timeout_minutes and blocking`,
      })),
    );
    // Any other unknown key is still just unknown, at the top level or on an app.
    expect(
      blockIssues(
        appsBlock(
          app("web", "      branches: [main]\n"),
          "  branches: [main]\n  image: node24\n  env: x\n",
        ),
      ),
    ).toEqual([
      { path: "verify.apps[0].branches", message: "unknown key" },
      { path: "verify.env", message: "unknown key" },
    ]);
    // Never read as a valid block by the review's config either.
    expect(parseRepoConfigYaml(appsBlock(app("web"), top)).verify).toBeUndefined();
  });

  it("still wants branches, and at least one app", () => {
    expect(
      blockIssues(appsBlock(app("web"), "  image: node24\n")).map((issue) => issue.path),
    ).toEqual(["verify.branches"]);
    expect(
      blockIssues("verify:\n  image: node24\n  branches: [main]\n  apps: []\n").map(
        (issue) => issue.path,
      ),
    ).toEqual(["verify.apps"]);
  });

  it("wants an image on each app or at the top level", () => {
    expect(
      blockIssues(
        appsBlock(app("web") + app("api", "      image: node24\n"), "  branches: [main]\n"),
      ),
    ).toEqual([
      {
        path: "verify.apps[0].image",
        message: "set image on the app or at the top level of verify",
      },
    ]);
  });

  it("names apps with lowercase words, unique, never plan or all", () => {
    const issues = (name: string) =>
      blockIssues(appsBlock(app(name))).map((issue) => issue.message);
    for (const name of ["Web", "1web", "web_app", "-web", "a".repeat(33), '""']) {
      expect(issues(name), name).toEqual(["app names are lowercase words, like web"]);
    }
    for (const name of ["plan", "all"]) {
      expect(issues(name)).toEqual(["plan and all are reserved: give the app another name"]);
    }
    expect(parseVerifyRunsBlock(appsBlock(app("a".repeat(32)) + app("w-2")))).toBeDefined();
    expect(blockIssues(appsBlock(app("web") + app("api") + app("web")))).toEqual([
      { path: "verify.apps[2].name", message: "app names are unique" },
    ]);
  });

  it("wants 1 to 20 paths per app, each not blank and at most 200 characters", () => {
    const withPaths = (paths: string) =>
      appsBlock(
        `    - name: web\n      paths: ${paths}\n      start: [a]\n      ready: { port: 3000 }\n      environment: qa\n`,
      );
    const paths = (text: string) => [
      ...new Set(blockIssues(withPaths(text)).map((issue) => issue.path)),
    ];
    expect(paths("[]")).toEqual(["verify.apps[0].paths"]);
    expect(paths(JSON.stringify(Array.from({ length: 21 }, (_, index) => `p${index}/**`)))).toEqual(
      ["verify.apps[0].paths"],
    );
    expect(paths('["a/**", "  "]')).toEqual(["verify.apps[0].paths[1]"]);
    expect(paths('["a/**", ""]')).toEqual(["verify.apps[0].paths[1]"]);
    expect(paths(JSON.stringify(["x".repeat(201)]))).toEqual(["verify.apps[0].paths[0]"]);
    expect(
      parseVerifyRunsBlock(
        withPaths(JSON.stringify(["x".repeat(200), ...Array.from({ length: 19 }, () => "y")])),
      ),
    ).toBeDefined();
    // Paths are an app's: there are none at the top level.
    expect(
      blockIssues(appsBlock(app("web"), "  image: node24\n  branches: [main]\n  paths: [a]\n")),
    ).toEqual([{ path: "verify.paths", message: "unknown key" }]);
  });

  it("takes at most 10 apps", () => {
    const apps = (count: number) =>
      Array.from({ length: count }, (_, index) => app(`app-${index}`)).join("");
    expect(parseVerifyRunsBlock(appsBlock(apps(10)))).toBeDefined();
    expect(blockIssues(appsBlock(apps(11))).map((issue) => issue.path)).toEqual(["verify.apps"]);
  });

  it("checks each app's ready URL host against that app's hosts", () => {
    const ready = (hosts: string) =>
      `    - name: web\n      paths: ["**"]\n      start: [a]\n      ready: { url: https://web.example.com/health }\n      environment: qa\n      hosts: ${hosts}\n`;
    expect(blockIssues(appsBlock(ready("[]") + app("api")))).toEqual([
      {
        path: "verify.apps[0].ready.url",
        message: "the ready URL's host must be localhost or listed in hosts",
      },
    ]);
    // Another app's hosts don't count.
    expect(
      blockIssues(appsBlock(ready("[]") + app("api", "      hosts: [web.example.com]\n"))).map(
        (issue) => issue.path,
      ),
    ).toEqual(["verify.apps[0].ready.url"]);
    expect(parseVerifyRunsBlock(appsBlock(ready("[web.example.com]")))).toBeDefined();
  });

  it("checks each app's hosts against the deployment's approved hosts", () => {
    const block = parseVerifyRunsBlock(
      appsBlock(
        app("web", "      hosts: [a.example.com]\n") +
          app("api", "      hosts: [a.example.com, b.example.com]\n"),
      ),
    );
    if (block === undefined) throw new Error("no block");
    const policy = { repos: ["acme/web"], hosts: ["a.example.com"], images: [] };
    expect(verifyApps(block).map((entry) => unapprovedVerifyHosts(entry, policy))).toEqual([
      [],
      ["b.example.com"],
    ]);
  });

  it("describes both forms in the JSON Schema and the reference, each shared key once", () => {
    const verify = (jsonSchemas()["lgtmoose.repo.schema.json"] as SchemaNode).properties?.verify;
    const apps = verify?.anyOf?.[1]?.properties?.apps?.items?.properties;
    expect(new RegExp(apps?.name?.pattern ?? "", "u").test("web-2")).toBe(true);
    expect(verify?.anyOf?.[0]?.properties?.apps).toBeUndefined();
    const page = configReferenceMarkdown();
    expect(page).toContain("| `verify.apps` | list of object, at least 1 |");
    expect(page).toContain("| `verify.apps[].name` (required) | string matching");
    expect(page).toContain(
      "| `verify.apps[].paths` (required) | list of string matching `\\S`, at least 1 |",
    );
    expect(page.match(/\| `verify\.branches` \|/g)).toHaveLength(1);
    expect(page.match(/\| `verify\.image` \|/g)).toHaveLength(1);
  });
});

describe("verify environments' names", () => {
  it("lives under lgtmoose/verify/<owner>/<repo>/<env>, lowercased", () => {
    expect(SECRET_NAMES.verifyEnvironment("Acme/Web.App", "staging")).toBe(
      "lgtmoose/verify/acme/web.app/staging",
    );
    expect(verifyEnvironmentPrefix("acme/web")).toBe("lgtmoose/verify/acme/web/");
    expect(VERIFY_SECRET_PREFIX).toBe("lgtmoose/verify/");
    expect(verifySecretFile("acme/web_app", "qa-1")).toBe("lgtmoose__verify__acme__web_app__qa-1");
  });

  it("refuses names that would leave the repository's prefix", () => {
    expect(() => SECRET_NAMES.verifyEnvironment("acme/web", "../x")).toThrow();
    expect(() => SECRET_NAMES.verifyEnvironment("acme/web", "a/b")).toThrow();
    expect(() => SECRET_NAMES.verifyEnvironment("acme/..", "qa")).toThrow();
    expect(() => SECRET_NAMES.verifyEnvironment("acme", "qa")).toThrow();
  });
});

describe("parseVerifyEnvironmentValue", () => {
  it("reads an object of names to strings", () => {
    expect(parseVerifyEnvironmentValue('{"A":"1","B_2":""}')).toEqual({ A: "1", B_2: "" });
  });

  it("never quotes the value when it can't read it", () => {
    for (const text of ['{"A": 1, "s3cr3t": "hunter2"}', "hunter2", '["hunter2"]']) {
      expect(() => parseVerifyEnvironmentValue(text)).toThrow(
        expect.objectContaining({ message: expect.not.stringContaining("hunter2") }),
      );
    }
  });
});
