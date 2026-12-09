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
  readVerifyRunsEnv,
  unapprovedVerifyHosts,
  verifyRunSetup,
  verifyRunsAllowBranch,
  verifyRunsAllowRepo,
  verifyRunsEnv,
  verifyRunsPolicy,
  verifyRunsProp,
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

function blockIssues(text: string) {
  try {
    parseVerifyRunsBlock(text);
  } catch (error) {
    if (error instanceof ConfigError) return error.issues;
    throw error;
  }
  throw new Error("expected parseVerifyRunsBlock to throw");
}

const BLOCK = `
verify:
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
        parseDeployConfig({ ...minimal, verify: { enabled: true, repos: ["acme/web"] } }),
      ),
    );
  });

  it("gives a verifyRuns property only when there's a policy", () => {
    expect(verifyRunsProp(undefined)).toEqual({});
    expect("verifyRuns" in verifyRunsProp(undefined)).toBe(false);
    const policy = { repos: ["acme/web"], hosts: [] };
    expect(verifyRunsProp(policy)).toEqual({ verifyRuns: policy });
  });

  it("is off with enabled: false, whatever it lists", () => {
    const config = parseDeployConfig({
      ...minimal,
      verify: { enabled: false, repos: ["acme/web"], hosts: ["api.example.com"] },
    });
    expect(verifyRunsPolicy(config)).toBeUndefined();
  });

  it("gives the listed repositories, lowercased, and the approved hosts when on", () => {
    const config = parseDeployConfig({
      ...minimal,
      verify: { enabled: true, repos: ["Acme/Web", "acme/web"], hosts: ["api.example.com"] },
    });
    const policy = verifyRunsPolicy(config);
    expect(policy).toEqual({ repos: ["acme/web"], hosts: ["api.example.com"] });
    expect(policy !== undefined && verifyRunsAllowRepo(policy, "ACME/web")).toBe(true);
    expect(policy !== undefined && verifyRunsAllowRepo(policy, "acme/api")).toBe(false);
  });

  it("wants at least one repository when on", () => {
    expect(deployIssues({ ...minimal, verify: { enabled: true } })).toEqual([
      expect.objectContaining({ path: "verify.repos" }),
    ]);
  });

  it("refuses a repository outside allowedOrgs", () => {
    expect(deployIssues({ ...minimal, verify: { enabled: true, repos: ["other/web"] } })).toEqual([
      { path: "verify.repos[0]", message: "other/web isn't in allowedOrgs" },
    ]);
  });

  it("refuses a release's images when on: a release has no verify runner image yet", () => {
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    const images = {
      source: "release" as const,
      version: "0.1.0",
      digests: { control: digest("a"), sandbox: digest("b"), egressProxy: digest("c") },
    };
    expect(
      deployIssues({ ...minimal, images, verify: { enabled: true, repos: ["acme/web"] } }),
    ).toEqual([
      {
        path: "verify.enabled",
        message:
          'a release has no verify runner image yet: use images: { source: "build" } with verify runs',
      },
    ]);
    expect(configIssues({ ...minimal, images, verify: { enabled: false } })).toEqual([]);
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
        secrets: {},
      },
    });
    expect(issues.map((issue) => issue.path).sort()).toEqual(
      ["verify", "verify.hosts[0]", "verify.hosts[1]", "verify.repos[0]", "verify.repos[1]"].sort(),
    );
  });

  it("carries the policy to the conversation Lambda and back", () => {
    const policy = { repos: ["acme/web"], hosts: ["api.example.com"] };
    expect(readVerifyRunsEnv(verifyRunsEnv(policy))).toEqual(policy);
    expect(readVerifyRunsEnv(undefined)).toBeUndefined();
    expect(readVerifyRunsEnv("  ")).toBeUndefined();
    expect(verifyRunsEnv({ repos: ["acme/web", "acme/api"], hosts: [] })).toBe(
      "acme/web,acme/api;",
    );
    expect(readVerifyRunsEnv("acme/web,acme/api;")).toEqual({
      repos: ["acme/web", "acme/api"],
      hosts: [],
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
      configIssues({ ...minimal, verify: { enabled, repos, hosts } });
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

describe("verify: in .lgtmoose.yaml", () => {
  it("is left out by default", () => {
    expect(parseRepoConfigYaml("").verify).toBeUndefined();
    expect(parseVerifyRunsBlock("rulepacks: [generic]")).toBeUndefined();
    expect(parseVerifyRunsBlock(undefined)).toBeUndefined();
  });

  it("reads start commands, a ready URL, the timeout, environment, hosts and branches", () => {
    const block = parseVerifyRunsBlock(BLOCK);
    expect(block).toEqual({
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
    const block = parseVerifyRunsBlock(BLOCK);
    if (block === undefined) throw new Error("no block");
    expect(verifyRunSetup(block)).toEqual({
      start: { commands: ["pnpm install --frozen-lockfile", "pnpm dev"] },
      ready: { url: "http://localhost:3000/health" },
      readyTimeoutMinutes: 5,
      environment: "staging",
      hosts: ["api.staging.example.com"],
    });
    const image = parseVerifyRunsBlock(
      "verify:\n  image: ghcr.io/acme/web-verify:1\n  ready: { port: 8080 }\n  environment: qa\n  branches: [main, release]\n  blocking: true\n",
    );
    if (image === undefined) throw new Error("no block");
    expect(verifyRunSetup(image)).toEqual({
      start: { image: "ghcr.io/acme/web-verify:1" },
      ready: { port: 8080 },
      readyTimeoutMinutes: 10,
      environment: "qa",
      hosts: [],
    });
    expect(image.blocking).toBe(true);
    expect(verifyRunsAllowBranch(image, "release")).toBe(true);
    expect(verifyRunsAllowBranch(image, "Release")).toBe(false);
  });

  it("wants start or image, not both or neither", () => {
    const base = "  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n";
    expect(blockIssues(`verify:\n${base}`)).toEqual([
      { path: "verify", message: "give start (a list of commands) or image: neither is set" },
    ]);
    expect(blockIssues(`verify:\n  start: [a]\n  image: ghcr.io/acme/x:1\n${base}`)).toEqual([
      { path: "verify.image", message: "give start or image, not both" },
    ]);
  });

  it("names an unknown key by its own path, and keeps zod's message for the block itself", () => {
    const base = "  start: [a]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n";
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
      "verify:\n  start: [a]\n  ready: { port: 0 }\n  environment: DATABASE_URL=postgres://x\n  branches: []\n  hosts: [github.com]\n  env: { A: b }\n",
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

  it("takes image tags with upper case, as Docker does, and lower-case repository paths", () => {
    const yaml = (image: string) =>
      `verify:\n  image: "${image}"\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n`;
    const issuesOf = (image: string) => blockIssues(yaml(image));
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
      expect(parseVerifyRunsBlock(yaml(image))?.image, image).toBe(image);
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
      // The name, without the tag, past 255.
      `acme/${"w".repeat(251)}:1`,
    ]) {
      expect(
        issuesOf(image).map((issue) => issue.path),
        image,
      ).toEqual(["verify.image"]);
    }
  });

  it("refuses a blank start command", () => {
    const issues = blockIssues(
      'verify:\n  start: [pnpm dev, "   "]\n  ready: { port: 3000 }\n  environment: qa\n  branches: [main]\n',
    );
    expect([...new Set(issues.map((issue) => issue.path))]).toEqual(["verify.start[1]"]);
  });

  it("describes ready's two forms and start's non-blank commands in the JSON Schema and reference", () => {
    const verify = (jsonSchemas()["lgtmoose.repo.schema.json"] as SchemaNode).properties?.verify;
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
        "verify:\n  start: [a]\n  ready: { url: https://example.org/health }\n  environment: qa\n  branches: [main]\n",
      ),
    ).toEqual([
      {
        path: "verify.ready.url",
        message: "the ready URL's host must be localhost or listed in hosts, not example.org",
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
        { repos: ["acme/web"], hosts: ["a.example.com"] },
      ),
    ).toEqual(["b.example.com"]);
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
