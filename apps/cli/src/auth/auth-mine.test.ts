import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_PERSONAL_PROVIDER_ID } from "@lgtmoose/config";
import {
  COMPOSE_RUNNER_UID,
  secretsDirPersonStore,
  type PersonAccountStore,
  type RemoveOutcome,
} from "@lgtmoose/person-credentials";
import { describe, expect, it, vi } from "vitest";
import { runAuth, type AuthDeps } from "./auth.js";
import { IdentityError, verifyGitHubIdentity } from "./identity.js";
import { COMPOSE_CONFIG, nodeFiles, readJsonConfig } from "../paths.js";

/** `lgtmoose auth claude --mine` and `auth remove --mine` (NIC-1230). */

const LEGACY = LEGACY_PERSONAL_PROVIDER_ID;
const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";

/** The changes only someone with several accounts makes: no test here expects one. */
const unused = async () => {
  throw new Error("only with several accounts");
};
const NO_ACCOUNT_CHANGES = { add: unused, rename: unused, reorder: unused };

function harness(
  options: {
    answers?: string[];
    confirm?: boolean;
    identity?: { id: number; login: string } | Error;
    personal?: boolean;
    /** Providers for lgtmoose.config.ts, in place of one shared Bedrock provider. */
    providers?: Record<string, unknown>[];
    /** What the recording store's describe says, per provider id. */
    described?: Record<string, { login: string; auth: string; storedAt?: Date }>;
    /** False: GitHub says who they are, but they're no longer a member of an allowed org. */
    member?: boolean;
    /** What a compose secrets directory store says the runner can't read yet. */
    runnerCannotRead?: string[];
    /** The store says it couldn't update the tags. */
    untagged?: boolean;
    /** The store says only the first-stored date couldn't be read. */
    dateUntagged?: boolean;
    /** The store says the same token was stored again, keeping this first date. */
    firstStoredAt?: Date;
    /** A real store to use instead of the recording one. */
    store?: PersonAccountStore;
    /** What the recording store's remove says. */
    removeOutcome?: RemoveOutcome;
    /** Read the configs from the disk, in place of a lgtmoose.config.ts built from the above. */
    configPath?: string;
    composeConfigPath?: string;
  } = {},
) {
  const stored: { userId: number; login: string; token: string }[] = [];
  const removed: number[] = [];
  const providers: string[] = [];
  const asked: (readonly string[] | undefined)[] = [];
  const where: unknown[] = [];
  const out: string[] = [];
  const answers = [...(options.answers ?? [TOKEN])];
  const listOf = async (providerId: string) => {
    const info = await describeOne(providerId);
    return info === undefined ? [] : [{ ...info, account: 1 }];
  };
  const describeOne = async (providerId: string) =>
    options.described?.[providerId] as Awaited<ReturnType<PersonAccountStore["describe"]>>;
  const store: PersonAccountStore = {
    ...NO_ACCOUNT_CHANGES,
    store: async (userId, login, credential, token) => {
      stored.push({ userId, login, token });
      providers.push(`${credential.providerId}/${credential.harness}/${credential.auth}`);
      return {
        outcome: "created" as const,
        ...(options.runnerCannotRead === undefined
          ? {}
          : { runnerCannotRead: options.runnerCannotRead }),
        ...(options.untagged === true ? { tagged: false as const } : {}),
        ...(options.dateUntagged === true ? { dateTagged: false as const } : {}),
        ...(options.firstStoredAt === undefined ? {} : { firstStoredAt: options.firstStoredAt }),
      };
    },
    remove: async (userId, providerId) => {
      removed.push(userId);
      providers.push(providerId);
      return (
        options.removeOutcome ?? {
          status: "removed",
          deletionDate: new Date("2026-12-08T10:00:00Z"),
        }
      );
    },
    describe: async (_userId, providerId) => describeOne(providerId),
    list: async (_userId, providerId) => listOf(providerId),
    overview: async (_userId, providerId) => ({ accounts: await listOf(providerId), removed: [] }),
  };
  // The same config for lgtmoose.config.ts and docker compose's JSON, unless read from the disk.
  const config = () => ({
    region: "eu-west-2",
    allowedOrgs: ["acme"],
    providers: options.providers ?? [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    ...(options.providers === undefined
      ? { personalCredentials: { claude: options.personal ?? true } }
      : {}),
  });
  const deps: AuthDeps = {
    configPath: options.configPath ?? "/repo/lgtmoose.config.ts",
    compose:
      options.composeConfigPath === undefined
        ? { path: "/repo/deploy/compose/lgtmoose.config.json", readJson: async () => config() }
        : { path: options.composeConfigPath, readJson: readJsonConfig },
    files:
      options.configPath !== undefined
        ? nodeFiles
        : { exists: async () => true, loadConfig: async () => config() },
    prompter: {
      password: async ({ validate }) => {
        for (;;) {
          const answer = answers.shift();
          if (answer === undefined) throw new Error("no more answers");
          if ((validate?.(answer) ?? true) === true) return answer;
        }
      },
      confirm: async () => options.confirm ?? true,
    },
    credentials: () => {
      throw new Error("--mine never touches a provider's credential");
    },
    bedrock: () => {
      throw new Error("unused");
    },
    run: vi.fn(async () => 0),
    trapSignals: () => () => {},
    out: (text) => out.push(text),
    readKeyFile: async () => "",
    personCredentials: (target) => {
      where.push(target);
      return options.store ?? store;
    },
    whoAmI: async (allowedOrgs) => {
      const identity = options.identity ?? { id: 583231, login: "dev" };
      if (identity instanceof Error) throw identity;
      asked.push(allowedOrgs);
      if (allowedOrgs !== undefined && options.member === false) {
        throw new IdentityError(`${identity.login} isn't an active member of acme.`);
      }
      return identity;
    },
  };
  const go = async (argv: string[]) => {
    const result = await runAuth(argv, async () => deps);
    return { ...result, all: [...out, result.stdout, result.stderr].join("") };
  };
  return { go, stored, removed, providers, where, asked, run: deps.run };
}

describe("auth claude --mine", () => {
  it("stores the token under the caller's own GitHub user ID, after the vendor-terms warning", async () => {
    const h = harness({ answers: ["sk-ant-api03-not-this-one-xxxxxxx", TOKEN] });
    const result = await h.go(["claude", "--mine"]);
    expect(result.exitCode).toBe(0);
    expect(h.stored).toEqual([{ userId: 583231, login: "dev", token: TOKEN }]);
    expect(h.where).toEqual([{ region: "eu-west-2" }]);
    expect(h.run).toHaveBeenCalledWith("claude", ["setup-token"], {});
    expect(result.all).toContain("Warning: this stores a credential tied to one person's");
    expect(result.all).toContain(`lgtmoose/person/583231/${LEGACY}`);
    expect(result.all).not.toContain(TOKEN);
  });

  it("stores nothing when GitHub can't say who you are, or you decline the terms", async () => {
    const stranger = harness({
      identity: new IdentityError("dev isn't an active member of acme."),
    });
    const refused = await stranger.go(["claude", "--mine", "--paste"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("isn't an active member");
    expect(stranger.stored).toEqual([]);
    const declined = harness({ confirm: false });
    expect((await declined.go(["claude", "--mine", "--paste"])).exitCode).toBe(1);
    expect(declined.stored).toEqual([]);
  });

  it("says when personal tokens are off in the config, and writes to a compose secrets directory", async () => {
    const h = harness({ personal: false });
    const result = await h.go([
      "claude",
      "--mine",
      "--paste",
      "--secrets-dir",
      "deploy/compose/secrets/person",
    ]);
    expect(result.exitCode).toBe(0);
    expect(h.where).toEqual([{ secretsDir: "deploy/compose/secrets/person" }]);
    // The file it read and the advice both are compose's.
    expect(result.stdout).toContain(
      "personalCredentials.claude is off and lgtmoose.config.json has no personal provider",
    );
    expect(result.stdout).toContain(
      'Then apply the config change as in docs/compose.md, "Applying a config change".',
    );
    expect(result.stdout).not.toContain("deployed");
    expect(h.run).not.toHaveBeenCalled();
  });

  it("warns when the token is stored but its tags couldn't be updated", async () => {
    const h = harness({ untagged: true });
    const result = await h.go(["claude", "--mine", "--paste"]);
    expect(result.exitCode).toBe(0);
    // Storing the same token again retries without restarting its expiry.
    expect(result.all).toContain(
      "Warning: your token is stored, but its tags couldn't be updated (the login, dev, and when this token was first stored, so its expiry counts from now). Storing the same token again retries, and keeps the date it was first stored.",
    );
    expect(result.all).toContain("Stored your Claude token");
  });

  it("says when the same token, stored again, was first stored", async () => {
    const again = await harness({ firstStoredAt: new Date("2026-03-01T09:30:00Z") }).go([
      "claude",
      "--mine",
      "--paste",
    ]);
    expect(again.all).toContain(
      `Stored your Claude token in lgtmoose/person/583231/${LEGACY} (eu-west-2) (first stored 2026-03-01 09:30 UTC).`,
    );
    // A new token: no first date to mention.
    const fresh = await harness().go(["claude", "--mine", "--paste"]);
    expect(fresh.all).not.toContain("first stored");
  });

  it("warns only about the date when only the first-stored date couldn't be read", async () => {
    const result = await harness({ dateUntagged: true }).go(["claude", "--mine", "--paste"]);
    expect(result.exitCode).toBe(0);
    expect(result.all).toContain(
      "Warning: your token is stored, but when it was first stored couldn't be read, so its expiry counts from now. Storing the same token again retries, and keeps the date it was first stored.",
    );
    expect(result.all).not.toContain("login");
  });

  it("stores an Enterprise Managed User's token, whose login has an underscore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lgtmoose-mine-"));
    try {
      const store = secretsDirPersonStore(dir, { uid: COMPOSE_RUNNER_UID });
      const h = harness({ identity: { id: 77, login: "jdoe_acme" }, store });
      const result = await h.go(["claude", "--mine", "--paste", "--secrets-dir", dir]);
      expect(result.exitCode).toBe(0);
      expect((await store.describe(77, LEGACY))?.login).toBe("jdoe_acme");
      // A login that isn't one is refused with a message, not a bare error.
      const bad = harness({ identity: { id: 78, login: "not.a.login" }, store });
      const refused = await bad.go(["claude", "--mine", "--paste", "--secrets-dir", dir]);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("login LGTMoose can't store a token under");
      expect(refused.stderr).not.toContain(TOKEN);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prints the chown the runner needs, and doesn't claim reviews use the token until then", async () => {
    const dir = "deploy/compose/secrets/person";
    const h = harness({
      runnerCannotRead: [dir, `${dir}/lgtmoose__person__583231`, `${dir}/my token.login`],
    });
    const result = await h.go(["claude", "--mine", "--paste", "--secrets-dir", dir]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("can't read it yet");
    expect(result.stdout).toContain(
      `sudo chown 10001 ${dir} ${dir}/lgtmoose__person__583231 '${dir}/my token.login'`,
    );
    expect(result.stdout).not.toContain("use it from now on");
    expect(result.stdout).not.toContain(TOKEN);
  });
});

describe("auth remove --mine", () => {
  it("removes only the caller's own token", async () => {
    const h = harness();
    const result = await h.go(["remove", "--mine", "--yes"]);
    expect(result.exitCode).toBe(0);
    expect(h.removed).toEqual([583231]);
    expect(result.stdout).toContain(`lgtmoose/person/583231/${LEGACY}`);
  });

  it("says honestly what a remove did: no longer used, deleted later, and revoke it if leaked", async () => {
    const result = await harness().go(["remove", "--mine", "--yes"]);
    expect(result.stdout).toBe(
      `LGTMoose no longer uses your Claude token: reviews of your pull requests use the configured providers from now on. lgtmoose/person/583231/${LEGACY}, with every version, is deleted on 2026-12-08 10:00 UTC. If you store a new token before then (pnpm lgtmoose auth claude --mine), the secret is kept, and the removed token's version stays in it, though LGTMoose never uses it. If the token may have leaked, revoke it with Anthropic too, in your claude.ai settings.\n`,
    );
    expect(result.stdout).not.toMatch(/erase|restores/i);
    // The tombstone landed, but the delete didn't: removed, and how to schedule it.
    const unscheduled = await harness({
      removeOutcome: { status: "removed", scheduled: false },
    }).go(["remove", "--mine", "--yes"]);
    expect(unscheduled.exitCode).toBe(0);
    // Already scheduled: no claim that storing again brings the token back.
    const again = await harness({ removeOutcome: { status: "already-removed" } }).go([
      "remove",
      "--mine",
      "--yes",
    ]);
    expect(again.stdout).toBe(
      `lgtmoose/person/583231/${LEGACY} was already scheduled for deletion, so LGTMoose doesn't use it. If you store a new token before it's deleted, the secret is kept for it, and the removed token's version stays in it, though LGTMoose never uses it.\n`,
    );
    expect(again.stdout).not.toMatch(/restores/);
    expect(unscheduled.stdout).toBe(
      `LGTMoose no longer uses your Claude token: reviews of your pull requests use the configured providers from now on. lgtmoose/person/583231/${LEGACY} couldn't be scheduled for deletion: run pnpm lgtmoose auth remove --mine again to schedule it. If the token may have leaked, revoke it with Anthropic too, in your claude.ai settings.\n`,
    );
  });

  it("lets someone who left the org remove their own token, but not store one or remove anyone else's", async () => {
    const h = harness({ member: false });
    // Storing needs the membership.
    expect((await h.go(["claude", "--mine", "--accept-vendor-terms"])).exitCode).toBe(1);
    expect(h.stored).toEqual([]);
    expect(h.asked[0]).toEqual(["acme"]);
    // Removing their own needs only who they are.
    const removed = await h.go(["remove", "--mine", "--yes"]);
    expect(removed.exitCode).toBe(0);
    expect(h.removed).toEqual([583231]);
    expect(h.asked[1]).toBeUndefined();
    // Nothing names another person's token.
    for (const argv of [
      ["remove", "--mine", "--yes", "42"],
      ["remove", "--mine", "--yes", "--id", "42"],
    ]) {
      expect((await h.go(argv)).exitCode).not.toBe(0);
    }
    expect(h.removed).toEqual([583231]);
  });

  it("removes nothing for someone GitHub doesn't vouch for", async () => {
    const h = harness({
      identity: new IdentityError("GitHub didn't accept your token (HTTP 401)."),
    });
    expect((await h.go(["remove", "--mine", "--yes"])).exitCode).toBe(1);
    expect(h.removed).toEqual([]);
  });
});

describe("verifyGitHubIdentity", () => {
  const GH_TOKEN = "gho_SECRETGITHUBTOKEN";
  /** GitHub answering these routes; `headers` go on every answer (a string is the scopes). */
  const github = (
    routes: Record<string, [number, unknown]>,
    headers?: string | Record<string, string>,
  ) => {
    const seen: { url: string; auth: string | null }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      seen.push({ url: path, auth: new Headers(init?.headers).get("authorization") });
      const [status, body] = routes[path] ?? [404, { message: "Not Found" }];
      return Response.json(body, {
        status,
        headers: typeof headers === "string" ? { "x-oauth-scopes": headers } : (headers ?? {}),
      });
    }) as typeof fetch;
    return { fetchFn, seen };
  };

  it("returns the numeric ID of an active member of an allowed org", async () => {
    const { fetchFn, seen } = github({
      "/user": [200, { id: 583231, login: "dev", type: "User" }],
      "/user/memberships/orgs/acme": [200, { state: "active" }],
    });
    expect(await verifyGitHubIdentity(fetchFn, GH_TOKEN, ["acme"])).toEqual({
      id: 583231,
      login: "dev",
    });
    expect(seen.every((call) => call.auth === `Bearer ${GH_TOKEN}`)).toBe(true);
  });

  it("accepts the owner of an allowed user account", async () => {
    const { fetchFn } = github({ "/user": [200, { id: 7, login: "Solo" }] });
    expect(await verifyGitHubIdentity(fetchFn, GH_TOKEN, ["solo"])).toEqual({
      id: 7,
      login: "Solo",
    });
  });

  it("refuses a bot, an outsider, a pending member, a bad token, and no token, never quoting it", async () => {
    const cases: [Record<string, [number, unknown]>, string | undefined][] = [
      [{ "/user": [200, { id: 9, login: "ci[bot]", type: "Bot" }] }, GH_TOKEN],
      [{ "/user": [200, { id: 9, login: "outsider", type: "User" }] }, GH_TOKEN],
      [
        {
          "/user": [200, { id: 9, login: "dev", type: "User" }],
          "/user/memberships/orgs/acme": [200, { state: "pending" }],
        },
        GH_TOKEN,
      ],
      [{ "/user": [401, { message: "Bad credentials" }] }, GH_TOKEN],
      [{}, undefined],
    ];
    for (const [routes, token] of cases) {
      const error = await verifyGitHubIdentity(github(routes).fetchFn, token, ["acme"]).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(IdentityError);
      expect((error as Error).message).not.toContain(GH_TOKEN);
    }
  });

  it("says how to get a token that can show memberships", async () => {
    const { fetchFn } = github(
      {
        "/user": [200, { id: 9, login: "dev", type: "User" }],
        "/user/memberships/orgs/acme": [403, { message: "Resource not accessible" }],
      },
      "repo",
    );
    await expect(verifyGitHubIdentity(fetchFn, GH_TOKEN, ["acme"])).rejects.toThrow("read:org");
  });

  it("tells a 403 for SSO, a rate limit or another refusal apart from a missing read:org", async () => {
    const routes: Record<string, [number, unknown]> = {
      "/user": [200, { id: 9, login: "dev", type: "User" }],
      "/user/memberships/orgs/acme": [403, { message: "Resource protected by SAML enforcement" }],
    };
    const refused = (headers: Record<string, string>) =>
      verifyGitHubIdentity(github(routes, headers).fetchFn, GH_TOKEN, ["acme"]).catch(
        (e: unknown) => (e as Error).message,
      );
    const sso = await refused({
      "x-oauth-scopes": "repo, read:org",
      "x-github-sso": "required; url=https://github.com/orgs/acme/sso?authorization_request=x",
    });
    expect(sso).toContain("single sign-on");
    expect(sso).not.toContain("read:org");
    // Even a classic token without read:org is told about SSO first: that's what GitHub asked.
    expect(await refused({ "x-oauth-scopes": "repo", "x-github-sso": "required" })).toContain(
      "single sign-on",
    );
    expect(await refused({ "x-oauth-scopes": "read:org", "x-ratelimit-remaining": "0" })).toContain(
      "rate limit",
    );
    const other = await refused({ "x-oauth-scopes": "repo, read:org" });
    expect(other).toContain("refused");
    expect(other).not.toContain("needs the read:org");
    expect(other).not.toContain(GH_TOKEN);
  });

  it("checks only who someone is, with no membership call, to remove their own token", async () => {
    const { fetchFn, seen } = github({ "/user": [200, { id: 9, login: "left", type: "User" }] });
    expect(await verifyGitHubIdentity(fetchFn, GH_TOKEN, undefined)).toEqual({
      id: 9,
      login: "left",
    });
    expect(seen.map((call) => call.url)).toEqual(["/user"]);
  });

  it("tells a classic token without read:org, which GitHub answers with a 404, that it needs the scope", async () => {
    const routes: Record<string, [number, unknown]> = {
      "/user": [200, { id: 9, login: "dev", type: "User" }],
      "/user/memberships/orgs/acme": [404, { message: "Not Found" }],
    };
    // A classic token with only `repo`: GitHub won't show it memberships, and says 404.
    await expect(
      verifyGitHubIdentity(github(routes, "repo").fetchFn, GH_TOKEN, ["acme"]),
    ).rejects.toThrow("needs the read:org scope");
    // With read:org, a 404 really is "not a member".
    await expect(
      verifyGitHubIdentity(github(routes, "repo, read:org").fetchFn, GH_TOKEN, ["acme"]),
    ).rejects.toThrow("isn't an active member");
    // A fine-grained token has no scopes header: taken at its word.
    await expect(verifyGitHubIdentity(github(routes).fetchFn, GH_TOKEN, ["acme"])).rejects.toThrow(
      "isn't an active member",
    );
  });
});

describe("--mine for personal providers", () => {
  const providers = [
    { id: "bedrock", harness: "claude-code", auth: "bedrock" },
    { id: "codex-mine", harness: "codex", credentials: "personal", auth: "access-token" },
    { id: "grok", harness: "grok-build", credentials: "personal", auth: "api-key" },
    {
      id: "claude-mine",
      harness: "claude-code",
      credentials: "personal",
      auth: ["oauth-token", "api-key"],
    },
  ];

  it("removes the others when one provider's remove fails, says which, and exits 1", async () => {
    const tried: string[] = [];
    const store: PersonAccountStore = {
      ...NO_ACCOUNT_CHANGES,
      list: async () => [],
      overview: async () => ({ accounts: [], removed: [] }),
      store: async () => {
        throw new Error("not used");
      },
      describe: async () => undefined,
      remove: async (_userId, providerId) => {
        tried.push(providerId);
        if (providerId === "grok") {
          throw Object.assign(new Error("Secrets Manager timed out"), { name: "TimeoutError" });
        }
        return { status: "removed", deletionDate: new Date("2026-12-08T10:00:00Z") };
      },
    };
    const result = await harness({ providers, store }).go(["remove", "--mine", "--yes"]);
    expect(tried).toEqual(["codex-mine", "grok", "claude-mine"]);
    expect(result.exitCode).toBe(1);
    // What was removed is still said.
    expect(result.stdout).toContain("lgtmoose/person/583231/codex-mine, with every version");
    expect(result.stdout).toContain("lgtmoose/person/583231/claude-mine, with every version");
    expect(result.stderr).toContain("lgtmoose/person/583231/grok wasn't removed");
    expect(result.stderr).toContain("Secrets Manager timed out");
    expect(result.stderr).toContain("pnpm lgtmoose auth remove --mine again");
  });

  it("stores each under the caller's ID and the provider's own name", async () => {
    const h = harness({ providers, answers: ["sk-not-an-access-token", "SECRET-ACCESS"] });
    const codex = await h.go(["codex", "--mine", "--accept-vendor-terms"]);
    expect(codex.exitCode).toBe(0);
    expect(codex.all).toContain("lgtmoose/person/583231/codex-mine");
    expect(codex.all).toContain("your own ChatGPT plan");
    expect(h.providers).toEqual(["codex-mine/codex/access-token"]);
    expect(h.stored[0]?.token).toBe("SECRET-ACCESS");
    expect(codex.all).not.toContain("SECRET-ACCESS");

    const grok = harness({ providers, answers: ["key_SECRET"] });
    const grokked = await grok.go(["grok-build", "--mine"]);
    expect(grokked.exitCode).toBe(0);
    expect(grok.providers).toEqual(["grok/grok-build/api-key"]);
    // Without --id, the hints still name the provider: remove --mine alone removes them all.
    expect(grokked.stdout).toContain("Remove it with pnpm lgtmoose auth remove --mine --id grok.");
    expect(grokked.all.split("auth remove --mine --id grok")).toHaveLength(3);

    const key = harness({ providers, answers: ["sk-ant-api03-SECRET"] });
    const stored = await key.go(["api-key", "--provider", "anthropic", "--mine"]);
    expect(stored.exitCode).toBe(0);
    expect(key.providers).toEqual(["claude-mine/claude-code/api-key"]);
    expect(stored.all).not.toContain("subscription plan");

    const claude = harness({ providers });
    expect((await claude.go(["claude", "--mine", "--paste"])).exitCode).toBe(0);
    expect(claude.providers).toEqual(["claude-mine/claude-code/oauth-token"]);
  });

  it("stores an access token with --access-token, even where a ChatGPT sign-in comes first", async () => {
    const both = [
      {
        id: "codex-both",
        harness: "codex",
        credentials: "personal",
        auth: ["chatgpt-login", "access-token"],
      },
      { id: "bedrock", harness: "claude-code", auth: "bedrock" },
    ];
    const h = harness({ providers: both, answers: ["SECRET-ACCESS"] });
    const result = await h.go(["codex", "--mine", "--access-token", "--accept-vendor-terms"]);
    expect(result.exitCode).toBe(0);
    expect(h.providers).toEqual(["codex-both/codex/access-token"]);
    expect(h.stored[0]?.token).toBe("SECRET-ACCESS");

    // A provider that takes only a sign-in: refused, nothing stored.
    const signIn = [
      { id: "codex-login", harness: "codex", credentials: "personal", auth: "chatgpt-login" },
      { id: "bedrock", harness: "claude-code", auth: "bedrock" },
    ];
    const refused = harness({ providers: signIn });
    const no = await refused.go(["codex", "--mine", "--access-token", "--id", "codex-login"]);
    expect(no.exitCode).toBe(1);
    expect(no.stderr).toContain("doesn't store");
    expect(refused.stored).toEqual([]);
    const none = await refused.go(["codex", "--mine", "--access-token"]);
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toContain("No personal provider");
  });

  it("refuses a shared or unknown provider, and a method the provider doesn't take", async () => {
    const h = harness({ providers });
    const shared = await h.go(["claude", "--mine", "--id", "bedrock"]);
    expect(shared.stderr).toContain('Provider "bedrock" is shared');
    const unknown = await h.go(["claude", "--mine", "--id", "nope"]);
    expect(unknown.stderr).toContain('no personal provider "nope"');
    const wrong = await h.go(["grok-build", "--mine", "--id", "codex-mine"]);
    expect(wrong.stderr).toContain("doesn't store");
    // A personal provider's credential is never stored as a shared one.
    const notMine = await h.go(["grok-build", "--id", "grok"]);
    expect(notMine.exitCode).toBe(1);
    expect(notMine.stderr).toContain("--mine");
    expect(h.stored).toEqual([]);
  });

  it("lists and removes a credential still under the deprecated Claude provider", async () => {
    // Stored before personal providers, under lgtmoose/person/<id>: the config no longer names
    // that provider, but --mine still shows it and takes it back.
    const h = harness({
      providers,
      described: { [LEGACY]: { login: "dev", auth: "oauth-token" } },
    });
    const list = await h.go(["list", "--mine"]);
    expect(list.stdout).toContain(`${LEGACY}`);
    expect(list.stdout).toContain("claude-code/oauth-token");
    expect((await h.go(["remove", "--mine", "--yes"])).exitCode).toBe(0);
    expect(h.providers).toEqual(["codex-mine", "grok", "claude-mine", LEGACY]);
    // With no personal provider configured, the old Claude one is stored without --id, which
    // that config would refuse.
    const bare = harness({
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
    });
    const bareList = (await bare.go(["list", "--mine"])).stdout;
    expect(bareList).toContain("auth claude --mine\n");
    expect(bareList).not.toContain("--id");
    // Nothing stored under it: neither listed nor removed.
    const none = harness({ providers });
    expect((await none.go(["list", "--mine"])).stdout).not.toContain(LEGACY);
    expect((await none.go(["remove", "--mine", "--yes"])).exitCode).toBe(0);
    expect(none.providers).not.toContain(LEGACY);
  });

  it("lists which personal providers have a credential, and removes one or all", async () => {
    const h = harness({
      providers,
      described: {
        grok: { login: "dev", auth: "api-key", storedAt: new Date("2026-11-01T00:00:00Z") },
      },
    });
    const list = await h.go(["list", "--mine"]);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("grok-build/api-key, stored 2026-11-01");
    // It takes an access token only: the hint is the command that stores one.
    expect(list.stdout).toContain("auth codex --access-token --mine --id codex-mine");
    expect(list.stdout).toContain("auth claude --mine --id claude-mine");

    expect((await h.go(["remove", "--mine", "--yes", "--id", "grok"])).exitCode).toBe(0);
    expect(h.providers).toEqual(["grok"]);
    expect((await h.go(["remove", "--mine", "--yes"])).exitCode).toBe(0);
    expect(h.providers).toEqual(["grok", "codex-mine", "grok", "claude-mine"]);
    // Nothing stored for an id that isn't a personal provider.
    expect((await h.go(["remove", "--mine", "--yes", "--id", "other"])).exitCode).toBe(1);
    // One that can't be a provider id at all is refused as the flags are read, not as a raw error.
    const bad = await h.go(["remove", "--mine", "--yes", "--id", "Not_An_Id"]);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain('"Not_An_Id" isn\'t a provider id: lowercase letters');
    expect(bad.stderr).not.toContain("not a provider id");
  });
});

describe("--mine under docker compose: deploy/compose/lgtmoose.config.json", () => {
  // A checkout run under compose: a JSON config with `$schema`, and maybe a lgtmoose.config.ts.
  const composeCheckout = async (config: string) => {
    const root = await mkdtemp(join(tmpdir(), "lgtmoose-compose-"));
    await mkdir(join(root, "deploy/compose/secrets/person"), { recursive: true });
    await writeFile(join(root, COMPOSE_CONFIG), config);
    return {
      root,
      paths: {
        configPath: join(root, "lgtmoose.config.ts"),
        composeConfigPath: join(root, COMPOSE_CONFIG),
      },
    };
  };
  const CONFIG = JSON.stringify({
    $schema: "../../packages/config/schema/lgtmoose.config.schema.json",
    region: "us-east-1",
    allowedOrgs: ["acme"],
    providers: [
      { id: "claude", harness: "claude-code", auth: "api-key" },
      { id: "claude-mine", harness: "claude-code", auth: "oauth-token", credentials: "personal" },
    ],
  });
  const dir = "deploy/compose/secrets/person";

  it("reads the compose config, without its $schema, to store and remove a person's own token", async () => {
    const { root, paths } = await composeCheckout(CONFIG);
    try {
      const h = harness({
        ...paths,
        described: { "claude-mine": { login: "dev", auth: "oauth-token" } },
      });
      const stored = await h.go([
        "claude",
        "--mine",
        "--paste",
        "--id",
        "claude-mine",
        "--secrets-dir",
        dir,
      ]);
      expect(stored.stderr).toBe("");
      expect(stored.exitCode).toBe(0);
      expect(h.providers).toEqual(["claude-mine/claude-code/oauth-token"]);
      expect(h.where).toEqual([{ secretsDir: dir }]);
      const removed = await h.go(["remove", "--mine", "--yes", "--secrets-dir", dir]);
      expect(removed.stderr).toBe("");
      expect(removed.exitCode).toBe(0);
      expect(h.providers).toEqual(["claude-mine/claude-code/oauth-token", "claude-mine"]);
      // It reads the file as it is now: renamed, as in the upgrade note, the new id is used.
      await writeFile(join(root, COMPOSE_CONFIG), CONFIG.replaceAll("claude-mine", "claude-new"));
      const renamed = await h.go(["remove", "--mine", "--yes", "--secrets-dir", dir]);
      expect(renamed.exitCode).toBe(0);
      expect(h.providers.at(-1)).toBe("claude-new");
      // Messages name the file it read.
      const unknown = await h.go([
        "claude",
        "--mine",
        "--paste",
        "--id",
        "nope",
        "--secrets-dir",
        dir,
      ]);
      expect(unknown.stderr).toContain('lgtmoose.config.json has no personal provider "nope"');
      // A shared provider's credential is a file under compose, not something auth stores.
      const shared = await h.go([
        "claude",
        "--mine",
        "--paste",
        "--id",
        "claude",
        "--secrets-dir",
        dir,
      ]);
      expect(shared.stderr).toBe(
        'auth claude failed: Provider "claude" is shared: put its credential in ' +
          "deploy/compose/secrets/lgtmoose__provider__claude " +
          '(docs/compose.md, "Setting it up", step 2).\n',
      );
      const aws = await harness({
        providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
      }).go(["claude", "--mine", "--paste", "--id", "claude"]);
      expect(aws.stderr).toBe(
        'auth claude failed: Provider "claude" is shared: store its credential without --mine.\n',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("names --secrets-dir in every command it prints, so a copied one stays on compose", async () => {
    const { root, paths } = await composeCheckout(CONFIG);
    try {
      const h = harness(paths);
      const spaced = "my secrets/person";
      const stored = await h.go([
        "claude",
        "--mine",
        "--paste",
        "--id",
        "claude-mine",
        "--secrets-dir",
        spaced,
      ]);
      expect(stored.exitCode).toBe(0);
      // The vendor-terms warning's removal hint, and the one after storing.
      expect(stored.all).toContain(
        `pnpm lgtmoose auth remove --mine --id claude-mine --secrets-dir 'my secrets/person'\n`,
      );
      expect(stored.stdout).toContain(
        "Remove it with pnpm lgtmoose auth remove --mine --id claude-mine --secrets-dir 'my secrets/person'.",
      );
      const list = await h.go(["list", "--mine", "--secrets-dir", dir]);
      expect(list.exitCode).toBe(0);
      expect(list.stdout).toContain(
        `nothing stored: pnpm lgtmoose auth claude --mine --id claude-mine --secrets-dir ${dir}`,
      );
      // A token under the old name, in a real secrets directory: its migrate hint names it too.
      const secrets = join(root, "old secrets");
      await mkdir(secrets);
      await writeFile(join(secrets, "lgtmoose__person__583231"), TOKEN);
      await writeFile(join(secrets, "lgtmoose__person__583231.login"), "dev");
      const old = harness({ ...paths, store: secretsDirPersonStore(secrets) });
      const legacy = await old.go(["list", "--mine", "--secrets-dir", secrets]);
      expect(legacy.stderr).toBe("");
      expect(legacy.stdout).toContain(
        `(the old name: pnpm lgtmoose migrate person-secrets --secrets-dir '${secrets}' moves it)`,
      );
      // Without it, nothing names a secrets directory.
      const aws = harness();
      const plain = await aws.go(["claude", "--mine", "--paste"]);
      expect(plain.exitCode).toBe(0);
      expect(plain.all).not.toContain("--secrets-dir");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("removes a `person` credential after the provider's renamed, as the upgrade notes say", async () => {
    const { root, paths } = await composeCheckout(CONFIG);
    const secrets = join(root, dir);
    try {
      // Stored before the upgrade, under the personal provider then called `person`.
      const store = secretsDirPersonStore(secrets);
      await store.store(
        583231,
        "dev",
        { providerId: "person", harness: "claude-code", auth: "oauth-token" },
        TOKEN,
      );
      expect((await readdir(secrets)).sort()).toEqual([
        "lgtmoose__person__583231__person",
        "lgtmoose__person__583231__person.auth",
        "lgtmoose__person__583231__person.login",
      ]);
      // The config now names it `claude-mine`; the documented step removes the old one.
      const h = harness({ ...paths, store });
      const result = await h.go([
        "remove",
        "--mine",
        "--id",
        "person",
        "--yes",
        "--secrets-dir",
        secrets,
      ]);
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Deleted your person credential from the secrets directory.");
      expect(await readdir(secrets)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tells compose to add JSON and recreate, and AWS to add TS and deploy", async () => {
    const shared = JSON.stringify({
      region: "us-east-1",
      allowedOrgs: ["acme"],
      providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
    });
    const { root, paths } = await composeCheckout(shared);
    try {
      const compose = harness(paths);
      const codex = await compose.go(["codex", "--mine", "--secrets-dir", dir]);
      expect(codex.exitCode).toBe(1);
      expect(codex.stderr).toBe(
        'auth codex failed: No personal provider in lgtmoose.config.json takes {"harness":"codex","auth":"chatgpt-login"} ' +
          'or {"harness":"codex","auth":"access-token"}. Add one to "providers", for example ' +
          '{"id":"codex","harness":"codex","auth":"chatgpt-login","credentials":"personal"}, then ' +
          'apply the config change as in docs/compose.md, "Applying a config change".\n',
      );
      // The example is a provider the config takes.
      const example = JSON.parse(
        codex.stderr.slice(codex.stderr.indexOf("example ") + 8, codex.stderr.indexOf("}, ") + 1),
      ) as Record<string, unknown>;
      await writeFile(
        paths.composeConfigPath,
        JSON.stringify({ ...(JSON.parse(shared) as object), providers: [example] }),
      );
      const parsed = await compose.go(["list", "--mine", "--secrets-dir", dir]);
      expect(parsed.stderr).toBe("");
      expect(parsed.stdout).toContain("codex");
      // The old personal Claude token, with no personal provider: the same, not deploy.
      await writeFile(paths.composeConfigPath, shared);
      const claude = await compose.go(["claude", "--mine", "--paste", "--secrets-dir", dir]);
      expect(claude.exitCode).toBe(0);
      expect(claude.stdout).toContain(
        "personalCredentials.claude is off and lgtmoose.config.json has no personal provider, so " +
          "nothing uses it until one is added. Then " +
          'apply the config change as in docs/compose.md, "Applying a config change".\n',
      );

      const aws = harness({
        providers: [{ id: "claude", harness: "claude-code", auth: "api-key" }],
      });
      const awsCodex = await aws.go(["codex", "--mine"]);
      expect(awsCodex.exitCode).toBe(1);
      expect(awsCodex.stderr).toBe(
        'auth codex failed: No personal provider in lgtmoose.config.ts takes { harness: "codex", auth: "chatgpt-login" } ' +
          'or { harness: "codex", auth: "access-token" }. Add one with credentials: "personal", for ' +
          'example { id: "codex", harness: "codex", credentials: "personal", auth: "chatgpt-login" }, ' +
          "then run pnpm lgtmoose deploy.\n",
      );
      const awsClaude = await aws.go(["claude", "--mine", "--paste"]);
      expect(awsClaude.exitCode).toBe(0);
      expect(awsClaude.stdout).toContain(
        "personalCredentials.claude is off and lgtmoose.config.ts has no personal provider, so " +
          "nothing uses it until one is added and deployed.\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the compose config with --secrets-dir even when lgtmoose.config.ts exists", async () => {
    const { root, paths } = await composeCheckout(CONFIG);
    try {
      // The AWS deployment's config, with another personal provider.
      await writeFile(
        paths.configPath,
        'export default { region: "eu-west-2", allowedOrgs: ["acme"], providers: [{ id: "aws-mine", harness: "claude-code", auth: "oauth-token", credentials: "personal" }] };\n',
      );
      const h = harness(paths);
      const result = await h.go(["claude", "--mine", "--paste", "--secrets-dir", dir]);
      expect(result.exitCode).toBe(0);
      expect(h.providers).toEqual(["claude-mine/claude-code/oauth-token"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never reads the compose config without --secrets-dir, so AWS needs lgtmoose.config.ts", async () => {
    const { root, paths } = await composeCheckout(CONFIG);
    try {
      const h = harness(paths);
      const result = await h.go(["claude", "--mine", "--paste"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        `No config at ${paths.configPath}. Run pnpm lgtmoose setup first.`,
      );
      expect(h.stored).toEqual([]);
      expect(h.where).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("says which file is broken when the compose config isn't JSON, or isn't a config", async () => {
    const { root, paths } = await composeCheckout('{ "region": "us-east-1", ');
    try {
      const h = harness(paths);
      const result = await h.go(["claude", "--mine", "--paste", "--secrets-dir", dir]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`Couldn't load ${paths.composeConfigPath}`);
      expect(h.stored).toEqual([]);
      await writeFile(
        paths.composeConfigPath,
        JSON.stringify({ $schema: "x", region: "us-east-1" }),
      );
      const invalid = await h.go(["remove", "--mine", "--yes", "--secrets-dir", dir]);
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr).toContain("allowedOrgs");
      expect(invalid.stderr).not.toContain("$schema");
      expect(h.removed).toEqual([]);
      await rm(paths.composeConfigPath);
      const missing = await h.go(["remove", "--mine", "--yes", "--secrets-dir", dir]);
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toBe(
        `auth remove failed: No config at ${paths.composeConfigPath}. Under docker compose, copy ` +
          "deploy/compose/lgtmoose.config.example.json to deploy/compose/lgtmoose.config.json " +
          "(docs/compose.md).\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
