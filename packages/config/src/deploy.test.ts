import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigError } from "./errors.js";
import {
  LEGACY_PERSONAL_PROVIDER_ID,
  RESERVED_PROVIDER_ID,
  accessPolicy,
  chainFor,
  credentialConcurrency,
  effortEnv,
  personalChainForRole,
  personalProviders,
  defineConfig,
  isPlanCredential,
  modelFor,
  parseDeployConfig,
  personalClaude,
  personalModelFor,
  providerChain,
  resolveRoles,
  roleProvider,
  withoutSchemaKey,
  type DeployConfigInput,
} from "./deploy.js";
import { egressAllowlist } from "./egress.js";

const minimal = {
  allowedOrgs: ["lgtmoose"],
  providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
} satisfies DeployConfigInput;

function issuesOf(input: unknown) {
  try {
    parseDeployConfig(input);
  } catch (error) {
    if (error instanceof ConfigError) return error.issues;
    throw error;
  }
  throw new Error("expected parseDeployConfig to throw");
}

describe("parseDeployConfig", () => {
  it("refuses a coworker source on a port its network doesn't open (NIC-2057)", () => {
    const withUrl = (url: string) => ({
      ...minimal,
      coworker: { sources: [{ name: "linear" as const, url }] },
    });
    expect(JSON.stringify(issuesOf(withUrl("https://mcp.example.com:8443/mcp")))).toContain(
      "use port 443",
    );
    for (const url of ["https://mcp.example.com:443/mcp", "https://mcp.example.com/mcp"]) {
      expect(parseDeployConfig(withUrl(url)).coworker.sources).toHaveLength(1);
    }
  });

  it("wants the reconciler's lookback to cover at least its interval", () => {
    expect(
      issuesOf({ ...minimal, reconcileIntervalMinutes: 120, reconcileLookbackHours: 1 }),
    ).toEqual([expect.objectContaining({ path: "reconcileLookbackHours" })]);
    expect(
      parseDeployConfig({ ...minimal, reconcileIntervalMinutes: 60, reconcileLookbackHours: 1 }),
    ).toMatchObject({ reconcileLookbackHours: 1 });
  });

  it("caps thinking per tier and rejects a budget under the CLI's floor", () => {
    expect(
      parseDeployConfig({
        ...minimal,
        providers: [
          {
            id: "claude",
            harness: "claude-code",
            auth: "bedrock",
            thinkingTokens: { standard: 2000 },
          },
        ],
      }).providers[0],
    ).toMatchObject({ thinkingTokens: { standard: 2000 } });
    expect(
      issuesOf({
        ...minimal,
        providers: [
          { id: "claude", harness: "claude-code", auth: "bedrock", thinkingTokens: { fast: 200 } },
        ],
      }),
    ).toEqual([expect.objectContaining({ path: "providers[0].thinkingTokens.fast" })]);
  });

  it("takes an effort level per tier, refuses another level, and turns it into sandbox variables", () => {
    const provider = parseDeployConfig({
      ...minimal,
      providers: [
        {
          id: "claude",
          harness: "claude-code",
          auth: "oauth-token",
          effort: { fast: "medium", deep: "max" },
        },
      ],
    }).providers[0]!;
    expect(provider.effort).toEqual({ fast: "medium", deep: "max" });
    expect(effortEnv(provider)).toEqual({
      LGTMOOSE_FAST_EFFORT: "medium",
      LGTMOOSE_DEEP_EFFORT: "max",
    });
    expect(effortEnv({})).toEqual({});
    expect(
      issuesOf({
        ...minimal,
        providers: [
          { id: "claude", harness: "claude-code", auth: "bedrock", effort: { standard: "ultra" } },
        ],
      }),
    ).toEqual([expect.objectContaining({ path: "providers[0].effort.standard" })]);
  });

  it("says, where people upgrade, that moving off personalCredentials waits on a limit", () => {
    const bedrock = { id: "bedrock", harness: "claude-code", auth: "bedrock" } as const;
    const legacy = parseDeployConfig({
      ...minimal,
      providers: [bedrock],
      personalCredentials: { claude: true },
    });
    const listed = parseDeployConfig({
      ...minimal,
      providers: [
        bedrock,
        {
          id: "claude-personal",
          harness: "claude-code",
          auth: "oauth-token",
          credentials: "personal",
        },
      ],
    });
    // The default changes from falling back at once to waiting...
    expect(accessPolicy(legacy).whenLimited).toBe("shared");
    expect(accessPolicy(listed).whenLimited).toBe("next-personal");
    // ...and the changeset and the upgrade notes say so, with the setting that keeps the old way.
    for (const path of [
      "../../../.changeset/personal-providers.md",
      "../../../docs/upgrading.md",
    ]) {
      const text = readFileSync(new URL(path, import.meta.url), "utf8");
      expect(text).toContain('access: { whenLimited: "shared" }');
      expect(text).toContain("65 minutes");
      // With the access gate a batch that waits that long ends unreviewed, waiting on the
      // author, and never goes to the shared providers; none fails.
      expect(text).not.toMatch(/before (it|the batch) fails/);
      expect(text).not.toMatch(/then (it|the batch) goes to the shared providers/);
      expect(text).toMatch(
        /then (it|the batch) ends unreviewed, waiting on the author's credentials/,
      );
      expect(text).toMatch(/never (goes to|uses) the shared providers/);
    }
  });

  it("keeps the legacy personal provider id for a Claude token provider", () => {
    const bedrock = { id: "bedrock", harness: "claude-code", auth: "bedrock" } as const;
    const listed = (provider: object) => ({
      ...minimal,
      providers: [
        bedrock,
        { id: LEGACY_PERSONAL_PROVIDER_ID, credentials: "personal", ...provider },
      ],
    });
    expect(
      parseDeployConfig(listed({ harness: "claude-code", auth: "oauth-token" })).providers[1],
    ).toMatchObject({ id: LEGACY_PERSONAL_PROVIDER_ID });
    for (const provider of [
      { harness: "codex", auth: "chatgpt-login" },
      { harness: "claude-code", auth: "api-key" },
      { harness: "claude-code", auth: ["oauth-token", "api-key"] },
    ]) {
      expect(issuesOf(listed(provider))).toEqual([
        expect.objectContaining({ path: "providers[1].id" }),
      ]);
    }
  });

  it("fills defaults for a minimal config", () => {
    expect(parseDeployConfig(minimal)).toEqual({
      region: "us-east-1",
      profile: "lean",
      allowedOrgs: ["lgtmoose"],
      providers: [
        {
          id: "claude",
          harness: "claude-code",
          credentials: "shared",
          auth: "bedrock",
          authMethods: ["bedrock"],
        },
      ],
      roles: {},
      maxConcurrency: 4,
      batchStaggerSeconds: 30,
      reconcileIntervalMinutes: 30,
      reconcileLookbackHours: 24,
      maxReplyJudgements: 10,
      maxExplanations: 5,
      commandAliases: [],
      commandHint: true,
      reviewDebounceSeconds: 60,
      feedback: { acceptanceThreshold: 0.5, minSamples: 3, maxCommentsPerRun: 100 },
      alarms: {},
      images: { source: "build" },
      budgets: { perPullRequest: {}, verifyPerRepoMonthlyUsd: 20, prices: {} },
      shadow: true,
      extraEgressHosts: [],
      learnings: {
        embeddings: { provider: "none" },
        maxPendingPerAuthor: 5,
        repeatThreshold: 2,
        bootstrapMaxCostUsd: 5,
      },
      // PR authors' own tokens are off unless asked for (NIC-1230).
      personalCredentials: { claude: false, concurrency: 2 },
      dashboard: true,
      coworker: {
        enabled: false,
        monthlyCapUsd: 100,
        admins: [],
        auditRetentionDays: 90,
        caps: { maxToolCalls: 20, maxTokens: 400_000, maxSeconds: 120, maxCostUsd: 1 },
        sources: [],
        allowedTools: [],
        writes: { allow: [], approvalMinutes: 60, undoMinutes: 10, perPersonPerSourcePerHour: 30 },
        linkHosts: [],
        databaseMaxStorageGiB: 50,
      },
    });
  });

  it("turns on PR authors' own Claude tokens only when asked (NIC-1230)", () => {
    const base = {
      allowedOrgs: ["acme"],
      providers: [{ id: "b", harness: "claude-code", auth: "bedrock" }],
    };
    expect(personalClaude(parseDeployConfig(base))).toBeUndefined();
    const on = parseDeployConfig({
      ...base,
      personalCredentials: { claude: true, models: { standard: "opus" } },
    });
    const personal = personalClaude(on);
    expect(personal).toEqual({ limit: 2, models: { standard: "opus" } });
    expect(personalModelFor(personal!, "standard")).toBe("opus");
    expect(personalModelFor(personal!, "fast")).toBe("haiku");
    expect(() =>
      parseDeployConfig({ ...base, personalCredentials: { claude: true, concurrency: 5 } }),
    ).toThrow();
    // Its API is reachable only when it's on.
    expect(egressAllowlist({ ...parseDeployConfig(base) })).not.toContain("api.anthropic.com");
    expect(egressAllowlist(on)).toContain("api.anthropic.com");
    // A personal provider's hosts are those of every auth method its people may store.
    const codex = parseDeployConfig({
      ...base,
      providers: [
        ...base.providers,
        {
          id: "codex",
          harness: "codex",
          credentials: "personal",
          auth: ["api-key", "chatgpt-login"],
        },
      ],
    });
    expect(egressAllowlist(codex)).toEqual(
      expect.arrayContaining(["api.openai.com", "chatgpt.com", "auth.openai.com"]),
    );
  });

  it("builds the images by default, or takes a release's images pinned by digest", () => {
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    const release = {
      source: "release" as const,
      version: "0.1.0",
      digests: { control: digest("a"), sandbox: digest("b"), egressProxy: digest("c") },
    };
    expect(parseDeployConfig({ ...minimal, images: release }).images).toEqual({
      ...release,
      registry: "ghcr.io/lgtmoose",
    });
    expect(
      issuesOf({
        ...minimal,
        images: { ...release, digests: { ...release.digests, control: "latest" } },
      }),
    ).toContainEqual(expect.objectContaining({ path: "images.digests.control" }));
    expect(
      issuesOf({ ...minimal, images: { source: "release", version: "0.1.0" } }),
    ).toContainEqual(expect.objectContaining({ path: "images.digests" }));
    // A release's sandbox image has no Grok Build CLI.
    expect(
      issuesOf({
        ...minimal,
        images: release,
        providers: [{ id: "cursor", harness: "grok-build", auth: "api-key" }],
      }),
    ).toContainEqual(expect.objectContaining({ path: "providers[0].harness" }));
  });

  it("takes a pending-learnings limit per author between 1 and 100", () => {
    expect(
      parseDeployConfig({ ...minimal, learnings: { maxPendingPerAuthor: 2 } }).learnings,
    ).toEqual({
      embeddings: { provider: "none" },
      maxPendingPerAuthor: 2,
      repeatThreshold: 2,
      bootstrapMaxCostUsd: 5,
    });
    expect(issuesOf({ ...minimal, learnings: { maxPendingPerAuthor: 0 } })).toEqual([
      expect.objectContaining({ path: "learnings.maxPendingPerAuthor" }),
    ]);
  });

  it("takes up to 5 command aliases that look like GitHub logins (NIC-1119)", () => {
    expect(parseDeployConfig({ ...minimal, commandAliases: ["lgtmoose"] }).commandAliases).toEqual([
      "lgtmoose",
    ]);
    for (const commandAliases of [
      ["@lgtmoose"],
      ["has space"],
      ["-leading"],
      ["double--hyphen"],
      ["x".repeat(40)],
      ["a", "b", "c", "d", "e", "f"],
    ]) {
      expect(() => parseDeployConfig({ ...minimal, commandAliases })).toThrow();
    }
  });

  it("takes a repeat threshold of at least 2 PRs for learnings from rejections", () => {
    expect(
      parseDeployConfig({ ...minimal, learnings: { repeatThreshold: 3 } }).learnings
        .repeatThreshold,
    ).toBe(3);
    expect(issuesOf({ ...minimal, learnings: { repeatThreshold: 1 } })).toEqual([
      expect.objectContaining({ path: "learnings.repeatThreshold" }),
    ]);
  });

  it("takes an embeddings provider for learnings, with each one's default model", () => {
    expect(
      parseDeployConfig({ ...minimal, learnings: { embeddings: { provider: "bedrock" } } })
        .learnings,
    ).toEqual({
      embeddings: { provider: "bedrock", model: "amazon.titan-embed-text-v2:0" },
      maxPendingPerAuthor: 5,
      repeatThreshold: 2,
      bootstrapMaxCostUsd: 5,
    });
    expect(
      parseDeployConfig({ ...minimal, learnings: { embeddings: { provider: "openai" } } })
        .learnings,
    ).toEqual({
      embeddings: { provider: "openai", model: "text-embedding-3-small" },
      maxPendingPerAuthor: 5,
      repeatThreshold: 2,
      bootstrapMaxCostUsd: 5,
    });
    expect(
      issuesOf({
        ...minimal,
        learnings: { embeddings: { provider: "openai", model: "ada-002" } },
      }),
    ).toEqual([expect.objectContaining({ path: "learnings.embeddings.model" })]);
  });

  it("accepts a full multi-provider config", () => {
    const config = parseDeployConfig(
      defineConfig({
        region: "eu-west-2",
        profile: "standard",
        allowedOrgs: ["lgtmoose", "example-org"],
        providers: [
          { id: "claude", harness: "claude-code", auth: "oauth-token", models: { deep: "opus" } },
          { id: "chatgpt", harness: "codex", auth: "chatgpt-login" },
          { id: "cursor", harness: "grok-build", auth: "service-account" },
        ],
        roles: { reviewer: "claude", verifier: "chatgpt" },
        maxConcurrency: 8,
        extraEgressHosts: ["models.internal.example.com"],
        tickets: { provider: "linear" },
        dashboard: false,
      }),
    );
    expect(config.providers).toHaveLength(3);
    expect(config.tickets).toEqual({
      provider: "linear",
      maxPerPullRequest: 3,
      teamKeys: [],
      detailsOnPublicRepos: false,
    });
  });

  it("refuses ticket providers that aren't built and bad ticket settings", () => {
    expect(issuesOf({ ...minimal, tickets: { provider: "jira" } })).toContainEqual(
      expect.objectContaining({ path: "tickets.provider" }),
    );
    expect(
      issuesOf({ ...minimal, tickets: { provider: "linear", maxPerPullRequest: 11 } }),
    ).toContainEqual(expect.objectContaining({ path: "tickets.maxPerPullRequest" }));
    expect(
      issuesOf({ ...minimal, tickets: { provider: "linear", teamKeys: ["ENG-1"] } }),
    ).toContainEqual(expect.objectContaining({ path: "tickets.teamKeys[0]" }));
  });

  it("rejects an auth method the harness doesn't support, naming the key", () => {
    const issues = issuesOf({
      ...minimal,
      providers: [{ id: "c", harness: "grok-build", auth: "bedrock" }],
    });
    expect(issues).toEqual([
      {
        path: "providers[0].auth",
        message: 'grok-build doesn\'t support "bedrock". Use one of: api-key, service-account',
      },
    ]);
  });

  it("refuses the old cursor-agent harness, naming grok-build", () => {
    expect(
      issuesOf({ ...minimal, providers: [{ id: "c", harness: "cursor-agent", auth: "api-key" }] }),
    ).toEqual([
      {
        path: "providers[0].harness",
        message: 'cursor-agent is now "grok-build": set harness: "grok-build"',
      },
    ]);
  });

  it("rejects roles that point at unknown providers", () => {
    const issues = issuesOf({ ...minimal, roles: { verifier: "gpt" } });
    expect(issues[0]?.path).toBe("roles.verifier");
    expect(issues[0]?.message).toContain('no provider with id "gpt"');
  });

  it("rejects duplicate provider ids", () => {
    const issues = issuesOf({
      ...minimal,
      providers: [
        { id: "claude", harness: "claude-code", auth: "bedrock" },
        { id: "claude", harness: "agent-sdk", auth: "api-key" },
      ],
    });
    expect(issues).toEqual([
      { path: "providers[1].id", message: 'duplicate provider id "claude"' },
    ]);
  });

  it("refuses a personal provider with the id legacy rows on a PR author's token have (NIC-1335)", () => {
    const issues = issuesOf({
      ...minimal,
      providers: [
        { id: "claude", harness: "claude-code", auth: "bedrock" },
        {
          id: RESERVED_PROVIDER_ID,
          harness: "claude-code",
          auth: "oauth-token",
          credentials: "personal",
        },
      ],
    });
    expect(issues).toEqual([
      {
        path: "providers[1].id",
        message: expect.stringContaining('"person" is reserved'),
      },
    ]);
  });

  it("accepts a shared provider called person: its rows have no person_id (NIC-1335)", () => {
    const config = parseDeployConfig({
      ...minimal,
      providers: [{ id: RESERVED_PROVIDER_ID, harness: "claude-code", auth: "bedrock" }],
    });
    expect(config.providers.map((provider) => provider.id)).toEqual([RESERVED_PROVIDER_ID]);
  });

  it("drops a JSON config's $schema, which isn't config, and leaves anything else as it is", () => {
    const raw = { $schema: "../schema.json", ...minimal };
    expect(parseDeployConfig(withoutSchemaKey(raw))).toEqual(parseDeployConfig(minimal));
    expect(raw.$schema).toBe("../schema.json");
    expect(withoutSchemaKey(minimal)).toBe(minimal);
    expect(withoutSchemaKey(null)).toBeNull();
    expect(withoutSchemaKey(["$schema"])).toEqual(["$schema"]);
  });

  it("rejects unknown keys, so typos don't pass silently", () => {
    const issues = issuesOf({ ...minimal, dashbaord: false });
    expect(issues[0]?.message).toMatch(/dashbaord/);
  });

  it("requires at least one org and one provider", () => {
    const paths = issuesOf({ allowedOrgs: [], providers: [] }).map((issue) => issue.path);
    expect(paths).toEqual(["allowedOrgs", "providers"]);
  });

  it("reports missing allowedOrgs even when providers is missing unless profile is cloud", () => {
    expect(issuesOf({ region: "us-east-1" }).map((issue) => issue.path)).toEqual([
      "allowedOrgs",
      "providers",
    ]);
    expect(issuesOf({ region: "us-east-1", profile: "cloud" }).map((issue) => issue.path)).toEqual([
      "providers",
    ]);
  });

  it("allows empty or omitted allowedOrgs when profile is cloud, while requiring it for lean and standard", () => {
    const cloudOmitted = parseDeployConfig({
      profile: "cloud",
      providers: minimal.providers,
    });
    expect(cloudOmitted.profile).toBe("cloud");
    expect(cloudOmitted.allowedOrgs).toEqual([]);

    const cloudEmpty = parseDeployConfig({
      profile: "cloud",
      allowedOrgs: [],
      providers: minimal.providers,
    });
    expect(cloudEmpty.allowedOrgs).toEqual([]);

    for (const profile of ["lean", "standard"] as const) {
      expect(issuesOf({ profile, providers: minimal.providers })).toEqual([
        { path: "allowedOrgs", message: "list at least one GitHub org or user" },
      ]);
      expect(issuesOf({ profile, allowedOrgs: [], providers: minimal.providers })).toEqual([
        { path: "allowedOrgs", message: "list at least one GitHub org or user" },
      ]);
    }
  });

  it("rejects wildcard egress hosts", () => {
    const issues = issuesOf({ ...minimal, extraEgressHosts: ["*.example.com"] });
    expect(issues[0]?.path).toBe("extraEgressHosts[0]");
  });

  it("puts every issue in the error message", () => {
    expect(() => parseDeployConfig({ allowedOrgs: [], providers: [] })).toThrow(
      /lgtmoose\.config\.ts is invalid:\n {2}- allowedOrgs: .*\n {2}- providers: /,
    );
  });
});

describe("isPlanCredential", () => {
  it("covers subscription credentials, including a Codex access token and a Grok Build user key", () => {
    expect(isPlanCredential({ harness: "claude-code", auth: "oauth-token" })).toBe(true);
    expect(isPlanCredential({ harness: "codex", auth: "chatgpt-login" })).toBe(true);
    expect(isPlanCredential({ harness: "codex", auth: "access-token" })).toBe(true);
    expect(isPlanCredential({ harness: "grok-build", auth: "api-key" })).toBe(true);
    expect(isPlanCredential({ harness: "grok-build", auth: "service-account" })).toBe(false);
    expect(isPlanCredential({ harness: "codex", auth: "api-key" })).toBe(false);
    expect(isPlanCredential({ harness: "claude-code", auth: "bedrock" })).toBe(false);
  });
});

describe("credentialConcurrency", () => {
  it("defaults to 1 for a ChatGPT sign-in, 2 for other plans and 16 for keys", () => {
    expect(credentialConcurrency({ harness: "codex", auth: "chatgpt-login" })).toBe(1);
    expect(credentialConcurrency({ harness: "claude-code", auth: "oauth-token" })).toBe(2);
    expect(credentialConcurrency({ harness: "grok-build", auth: "api-key" })).toBe(2);
    expect(credentialConcurrency({ harness: "codex", auth: "api-key" })).toBe(16);
    expect(credentialConcurrency({ harness: "grok-build", auth: "service-account" })).toBe(16);
  });

  it("takes the provider's concurrency", () => {
    const config = parseDeployConfig({
      ...minimal,
      providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token", concurrency: 1 }],
    });
    expect(credentialConcurrency(config.providers[0]!)).toBe(1);
  });

  it("refuses more than one task at once for a ChatGPT sign-in, or a limit out of range", () => {
    const codex = { id: "codex", harness: "codex", auth: "chatgpt-login" } as const;
    expect(issuesOf({ ...minimal, providers: [{ ...codex, concurrency: 2 }] })).toEqual([
      expect.objectContaining({ path: "providers[0].concurrency" }),
    ]);
    expect(
      parseDeployConfig({ ...minimal, providers: [{ ...codex, concurrency: 1 }] }),
    ).toBeTruthy();
    const key = { id: "k", harness: "codex", auth: "api-key" } as const;
    expect(issuesOf({ ...minimal, providers: [{ ...key, concurrency: 0 }] })).toHaveLength(1);
    expect(issuesOf({ ...minimal, providers: [{ ...key, concurrency: 65 }] })).toHaveLength(1);
  });
});

describe("resolveRoles", () => {
  it("uses the assigned provider, or the first provider when unassigned", () => {
    const config = parseDeployConfig({
      ...minimal,
      providers: [...minimal.providers, { id: "chatgpt", harness: "codex", auth: "api-key" }],
      roles: { verifier: "chatgpt" },
    });
    const roles = resolveRoles(config);
    expect(roles.verifier.id).toBe("chatgpt");
    expect(roles.reviewer.id).toBe("claude");
    expect(roles.ticketExtractor.id).toBe("claude");
  });
});

describe("modelFor", () => {
  it("uses the provider's model for a tier, else the harness default", () => {
    const config = parseDeployConfig({
      ...minimal,
      providers: [
        {
          id: "claude",
          harness: "claude-code",
          auth: "bedrock",
          models: { deep: "claude-opus-5-5" },
        },
        { id: "chatgpt", harness: "codex", auth: "api-key" },
      ],
    });
    const [claude, chatgpt] = config.providers;
    expect(claude && modelFor(claude, "deep")).toBe("claude-opus-5-5");
    expect(claude && modelFor(claude, "fast")).toBe("haiku");
    expect(claude && modelFor(claude, "standard")).toBe("sonnet");
    // Codex picks its own default model and maps the tier to a reasoning effort.
    expect(chatgpt && modelFor(chatgpt, "deep")).toBeUndefined();
  });

  it("refuses a model name with spaces or quotes", () => {
    const issues = issuesOf({
      ...minimal,
      providers: [
        { id: "claude", harness: "claude-code", auth: "bedrock", models: { fast: 'x" --y' } },
      ],
    });
    expect(issues.map((issue) => issue.path)).toContain("providers[0].models.fast");
  });
});

describe("providerChain", () => {
  it("starts on the role's provider and falls back to the others in order", () => {
    const config = parseDeployConfig({
      ...minimal,
      providers: [
        ...minimal.providers,
        { id: "chatgpt", harness: "codex", auth: "api-key" },
        { id: "bedrock2", harness: "claude-code", auth: "bedrock" },
      ],
      roles: { verifier: "chatgpt" },
    });
    const ids = (role: "verifier" | "reviewer") => providerChain(config, role).map((p) => p.id);
    expect(ids("verifier")).toEqual(["chatgpt", "claude", "bedrock2"]);
    expect(ids("reviewer")).toEqual(["claude", "chatgpt", "bedrock2"]);
  });
});

describe("personal providers", () => {
  const base = { allowedOrgs: ["lgtmoose"] };
  const claude = {
    id: "claude",
    harness: "claude-code",
    credentials: "personal",
    auth: ["oauth-token", "api-key"],
  } as const;
  const codex = {
    id: "codex",
    harness: "codex",
    credentials: "personal",
    auth: ["chatgpt-login", "api-key"],
  } as const;
  const bedrock = { id: "bedrock", harness: "claude-code", auth: "bedrock" } as const;
  const person = (stored: string[]) => ({ kind: "person" as const, userId: 7, stored });

  it("defaults to shared and gives auth as one method plus the full list", () => {
    const config = parseDeployConfig({ ...base, providers: [bedrock, claude] });
    expect(config.providers[0]).toMatchObject({
      credentials: "shared",
      auth: "bedrock",
      authMethods: ["bedrock"],
    });
    expect(config.providers[1]).toMatchObject({
      credentials: "personal",
      auth: "oauth-token",
      authMethods: ["oauth-token", "api-key"],
    });
  });

  it("refuses several methods on a shared provider, and the deployment's accounts as personal", () => {
    expect(
      issuesOf({ ...base, providers: [{ ...bedrock, auth: ["bedrock", "api-key"] }] }),
    ).toEqual([expect.objectContaining({ path: "providers[0].auth" })]);
    const shared = { id: "shared", harness: "claude-code", auth: "bedrock" } as const;
    expect(
      issuesOf({ ...base, providers: [{ ...bedrock, credentials: "personal" }, shared] }),
    ).toEqual([expect.objectContaining({ path: "providers[0].auth" })]);
    expect(
      issuesOf({
        ...base,
        providers: [{ ...claude, auth: ["oauth-token", "access-token"] }, bedrock],
      }),
    ).toEqual([expect.objectContaining({ path: "providers[0].auth" })]);
    expect(
      issuesOf({
        ...base,
        providers: [
          { id: "grok", harness: "grok-build", credentials: "personal", auth: "service-account" },
          bedrock,
        ],
      }),
    ).toEqual([expect.objectContaining({ path: "providers[0].auth" })]);
  });

  it("caps a personal provider's concurrency per person", () => {
    expect(issuesOf({ ...base, providers: [{ ...claude, concurrency: 5 }, bedrock] })).toEqual([
      expect.objectContaining({ path: "providers[0].concurrency" }),
    ]);
  });

  it("takes only personal providers: the access gate decides what has no credential to run on", () => {
    const config = parseDeployConfig({ ...base, providers: [claude, codex] });
    expect(config.providers.map((p) => p.id)).toEqual(["claude", "codex"]);
    // The defaults never send a PR to the shared providers.
    expect(accessPolicy(config)).toEqual({
      whenMissing: "block",
      whenLimited: "next-personal",
      bots: "skip",
    });
    expect(
      parseDeployConfig({ ...base, providers: [claude], access: { whenLimited: "wait" } }),
    ).toBeDefined();
    // With a shared provider too, as before.
    expect(parseDeployConfig({ ...base, providers: [claude, codex, bedrock] })).toBeDefined();
  });

  it("refuses access values that need a shared provider when there is none", () => {
    expect(
      issuesOf({
        ...base,
        providers: [claude],
        access: { whenMissing: "notify", whenLimited: "shared", bots: "shared" },
      }).map((issue) => issue.path),
    ).toEqual(["access.whenMissing", "access.whenLimited", "access.bots"]);
    expect(parseDeployConfig({ ...base, providers: [claude], access: {} })).toBeDefined();
    // With a shared provider, every value goes.
    expect(
      parseDeployConfig({
        ...base,
        providers: [claude, bedrock],
        access: { whenMissing: "notify", whenLimited: "shared", bots: "shared" },
      }),
    ).toBeDefined();
  });

  it("refuses personalCredentials beside personal providers", () => {
    expect(
      issuesOf({ ...base, providers: [claude, bedrock], personalCredentials: { claude: true } }),
    ).toEqual([expect.objectContaining({ path: "personalCredentials.claude" })]);
  });

  it("keeps roles and providerChain to shared providers", () => {
    const config = parseDeployConfig({ ...base, providers: [claude, bedrock] });
    expect(resolveRoles(config).reviewer.id).toBe("bedrock");
    expect(providerChain(config, "reviewer").map((p) => p.id)).toEqual(["bedrock"]);
    expect(() => resolveRoles(parseDeployConfig({ ...base, providers: [claude] }))).toThrow(
      /shared/,
    );
  });

  it("gives a personal-only deployment no shared chain, and its roles a personal provider", () => {
    const only = parseDeployConfig({
      ...base,
      providers: [codex, claude],
      roles: { reviewer: "claude" },
    });
    expect(providerChain(only, "reviewer")).toEqual([]);
    expect(providerChain(only, "verifier")).toEqual([]);
    expect(roleProvider(only, "reviewer")?.id).toBe("claude");
    expect(roleProvider(only, "verifier")?.id).toBe("codex");
    const mixed = parseDeployConfig({ ...base, providers: [claude, bedrock] });
    expect(roleProvider(mixed, "reviewer")?.id).toBe("bedrock");
  });

  describe("chainFor", () => {
    const config = parseDeployConfig({ ...base, providers: [claude, codex, bedrock] });

    it("reviews everything on shared providers when none is personal", () => {
      const plain = parseDeployConfig({ ...base, providers: [bedrock] });
      expect(chainFor(plain, { kind: "bot" })).toMatchObject({ kind: "review", personal: [] });
      expect(chainFor(plain, person([]))).toMatchObject({ kind: "review", notice: false });
    });

    it("blocks an author with nothing stored, and skips bots and forks, by default", () => {
      expect(chainFor(config, person([]))).toEqual({ kind: "missing" });
      expect(chainFor(config, { kind: "bot" })).toEqual({ kind: "skip" });
      expect(chainFor(config, { kind: "fork" })).toEqual({ kind: "skip" });
    });

    it("runs on the author's stored providers in config order, then waits", () => {
      const decision = chainFor(config, person(["codex", "claude"]));
      expect(decision).toMatchObject({ kind: "review", shared: [], waitWhenLimited: true });
      if (decision.kind !== "review") throw new Error("expected a review");
      expect(decision.personal.map((p) => p.id)).toEqual(["claude", "codex"]);
    });

    it("follows whenMissing notify, whenLimited wait and shared, and bots shared", () => {
      const withAccess = (access: object) =>
        parseDeployConfig({ ...base, providers: [claude, codex, bedrock], access });
      expect(chainFor(withAccess({ whenMissing: "notify" }), person([]))).toMatchObject({
        kind: "review",
        notice: true,
        shared: [expect.objectContaining({ id: "bedrock" })],
      });
      const waiting = chainFor(withAccess({ whenLimited: "wait" }), person(["claude", "codex"]));
      if (waiting.kind !== "review") throw new Error("expected a review");
      expect(waiting.personal.map((p) => p.id)).toEqual(["claude"]);
      expect(chainFor(withAccess({ whenLimited: "shared" }), person(["codex"]))).toMatchObject({
        waitWhenLimited: false,
        shared: [expect.objectContaining({ id: "bedrock" })],
      });
      expect(chainFor(withAccess({ bots: "shared" }), { kind: "fork" })).toMatchObject({
        kind: "review",
        personal: [],
      });
    });

    it("waits on the reviewer's provider under whenLimited wait when the author stored it", () => {
      const withRoles = parseDeployConfig({
        ...base,
        providers: [claude, codex, bedrock],
        access: { whenLimited: "wait" },
        roles: { reviewer: "codex" },
      });
      const ids = (decision: ReturnType<typeof chainFor>) =>
        decision.kind === "review" ? decision.personal.map((p) => p.id) : [];
      expect(ids(chainFor(withRoles, person(["claude", "codex"])))).toEqual(["codex"]);
      // Not stored: their first in config order.
      expect(ids(chainFor(withRoles, person(["claude"])))).toEqual(["claude"]);
    });

    it("keeps the deprecated personalCredentials behaviour: notify, shared, shared", () => {
      const legacy = parseDeployConfig({
        ...base,
        providers: [bedrock],
        personalCredentials: { claude: true, concurrency: 3 },
      });
      expect(personalProviders(legacy)).toEqual([
        expect.objectContaining({
          id: LEGACY_PERSONAL_PROVIDER_ID,
          harness: "claude-code",
          auth: "oauth-token",
          concurrency: 3,
        }),
      ]);
      expect(chainFor(legacy, person([]))).toMatchObject({ kind: "review", notice: true });
      expect(chainFor(legacy, { kind: "bot" })).toMatchObject({ kind: "review" });
      expect(chainFor(legacy, person([LEGACY_PERSONAL_PROVIDER_ID]))).toMatchObject({
        kind: "review",
        waitWhenLimited: false,
        shared: [expect.objectContaining({ id: "bedrock" })],
      });
    });
  });

  it("orders a personal chain by the role's provider", () => {
    const config = parseDeployConfig({
      ...base,
      providers: [claude, codex, bedrock],
      roles: { verifier: "codex" },
    });
    const mine = personalProviders(config);
    expect(personalChainForRole(config, mine, "verifier").map((p) => p.id)).toEqual([
      "codex",
      "claude",
    ]);
    expect(personalChainForRole(config, mine, "reviewer").map((p) => p.id)).toEqual([
      "claude",
      "codex",
    ]);
  });
});

describe("Cloud mode consumer and personal auth blocklist (NIC-1551)", () => {
  it("refuses every consumer/plan auth method in profile cloud while allowing shared enterprise/API auth", async () => {
    const { cloudAuthRefusal, isCloudDisallowedAuth, isCloudModeEnv } = await import("./deploy.js");

    for (const bad of [
      { id: "c-oauth", harness: "claude-code", auth: "oauth-token" },
      { id: "x-login", harness: "codex", auth: "chatgpt-login" },
      { id: "x-access", harness: "codex", auth: "access-token" },
      { id: "g-user", harness: "grok-build", auth: "api-key" },
    ] as const) {
      expect(issuesOf({ profile: "cloud", providers: [bad] }), bad.id).toEqual([
        expect.objectContaining({
          path: "providers[0].auth",
          message: expect.stringContaining('"cloud" profile'),
        }),
      ]);
      expect(isCloudDisallowedAuth(bad)).toBe(true);
      expect(cloudAuthRefusal(bad)).toContain("disallowed in Cloud mode");
    }

    for (const good of [
      { id: "claude-api", harness: "claude-code", auth: "api-key" },
      { id: "claude-bed", harness: "claude-code", auth: "bedrock" },
      { id: "claude-vtx", harness: "claude-code", auth: "vertex" },
      { id: "sdk-api", harness: "agent-sdk", auth: "api-key" },
      { id: "sdk-bed", harness: "agent-sdk", auth: "bedrock" },
      { id: "sdk-vtx", harness: "agent-sdk", auth: "vertex" },
      { id: "codex-api", harness: "codex", auth: "api-key" },
      { id: "grok-sa", harness: "grok-build", auth: "service-account" },
    ] as const) {
      const parsed = parseDeployConfig({ profile: "cloud", providers: [good] });
      expect(parsed.profile, good.id).toBe("cloud");
      expect(isCloudDisallowedAuth(good)).toBe(false);
      expect(cloudAuthRefusal(good)).toBeUndefined();
    }

    // Self-hosted profiles keep supporting every consumer/personal auth method unchanged.
    for (const profile of ["lean", "standard"] as const) {
      expect(
        parseDeployConfig({
          profile,
          allowedOrgs: ["acme"],
          providers: [
            { id: "claude", harness: "claude-code", auth: "oauth-token" },
            { id: "codex", harness: "codex", auth: "chatgpt-login" },
            { id: "codex-tok", harness: "codex", auth: "access-token" },
            { id: "grok", harness: "grok-build", auth: "api-key" },
          ],
        }).profile,
      ).toBe(profile);
    }

    expect(isCloudModeEnv({})).toBe(false);
    expect(isCloudModeEnv({ MULTI_TENANT: "true" })).toBe(true);
    expect(isCloudModeEnv({ CLOUD_INSTALLATIONS: "true" })).toBe(true);
    expect(isCloudModeEnv({ LGTMOOSE_PROFILE: "cloud" })).toBe(true);
    expect(isCloudModeEnv({ LGTMOOSE_PROFILE: "standard" })).toBe(false);
  });

  it("refuses personal providers, personalCredentials, and access in profile cloud", () => {
    expect(
      issuesOf({
        profile: "cloud",
        providers: [{ id: "mine", harness: "codex", credentials: "personal", auth: "api-key" }],
      }),
    ).toEqual([
      expect.objectContaining({
        path: "providers[0].credentials",
        message: expect.stringContaining('"cloud" profile'),
      }),
    ]);

    expect(
      issuesOf({
        profile: "cloud",
        providers: [
          { id: "mine", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
        ],
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "providers[0].credentials" }),
        expect.objectContaining({ path: "providers[0].auth" }),
      ]),
    );

    expect(
      issuesOf({
        profile: "cloud",
        providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
        personalCredentials: { claude: true },
      }),
    ).toEqual([
      expect.objectContaining({
        path: "personalCredentials.claude",
        message: expect.stringContaining('"cloud" profile'),
      }),
    ]);

    expect(
      issuesOf({
        profile: "cloud",
        providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
        access: { whenMissing: "block" },
      }),
    ).toEqual([
      expect.objectContaining({
        path: "access",
        message: expect.stringContaining('"cloud" profile'),
      }),
    ]);
  });
});
