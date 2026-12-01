import type { PersonCredentialStore } from "@lgtmoose/person-credentials";
import { describe, expect, it, vi } from "vitest";
import { runAuth, type AuthDeps } from "./auth.js";
import { IdentityError, verifyGitHubIdentity } from "./identity.js";

/** `lgtmoose auth claude --mine` and `auth remove --mine` (NIC-1230). */

const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-abcdefghijklmnop";

function harness(
  options: {
    answers?: string[];
    confirm?: boolean;
    identity?: { id: number; login: string } | Error;
    personal?: boolean;
  } = {},
) {
  const stored: { userId: number; login: string; token: string }[] = [];
  const removed: number[] = [];
  const where: unknown[] = [];
  const out: string[] = [];
  const answers = [...(options.answers ?? [TOKEN])];
  const store: PersonCredentialStore = {
    store: async (userId, login, token) => {
      stored.push({ userId, login, token });
      return { outcome: "created" };
    },
    remove: async (userId) => {
      removed.push(userId);
      return { status: "removed", deletionDate: new Date("2026-12-08T10:00:00Z") };
    },
    describe: async () => undefined,
  };
  const deps: AuthDeps = {
    configPath: "/repo/lgtmoose.config.ts",
    files: {
      exists: async () => true,
      loadConfig: async () => ({
        region: "eu-west-2",
        allowedOrgs: ["acme"],
        providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
        personalCredentials: { claude: options.personal ?? true },
      }),
    },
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
      return store;
    },
    whoAmI: async () => {
      const identity = options.identity ?? { id: 583231, login: "dev" };
      if (identity instanceof Error) throw identity;
      return identity;
    },
  };
  const go = async (argv: string[]) => {
    const result = await runAuth(argv, async () => deps);
    return { ...result, all: [...out, result.stdout, result.stderr].join("") };
  };
  return { go, stored, removed, where, run: deps.run };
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
    expect(result.all).toContain("lgtmoose/person/583231");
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
    expect(result.stdout).toContain("personalCredentials.claude is off");
    expect(h.run).not.toHaveBeenCalled();
  });
});

describe("auth remove --mine", () => {
  it("removes only the caller's own token", async () => {
    const h = harness();
    const result = await h.go(["remove", "--mine", "--yes"]);
    expect(result.exitCode).toBe(0);
    expect(h.removed).toEqual([583231]);
    expect(result.stdout).toContain("lgtmoose/person/583231");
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
  const github = (routes: Record<string, [number, unknown]>, scopes?: string) => {
    const seen: { url: string; auth: string | null }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      seen.push({ url: path, auth: new Headers(init?.headers).get("authorization") });
      const [status, body] = routes[path] ?? [404, { message: "Not Found" }];
      return Response.json(body, {
        status,
        ...(scopes === undefined ? {} : { headers: { "x-oauth-scopes": scopes } }),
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
    const { fetchFn } = github({
      "/user": [200, { id: 9, login: "dev", type: "User" }],
      "/user/memberships/orgs/acme": [403, { message: "Resource not accessible" }],
    });
    await expect(verifyGitHubIdentity(fetchFn, GH_TOKEN, ["acme"])).rejects.toThrow("read:org");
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
