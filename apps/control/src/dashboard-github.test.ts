import { describe, expect, it } from "vitest";
import { authorizeUrl, githubDashboard } from "./dashboard-github.js";

type Call = { url: string; init: RequestInit };

function fakeFetch(
  routes: Record<string, { status?: number; body: unknown; headers?: Record<string, string> }>,
) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const path = url.replace(/^https:\/\/[^/]+/, "");
    const route = routes[path];
    if (route === undefined) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      ...(route.headers === undefined ? {} : { headers: route.headers }),
    });
  };
  return { fetch, calls };
}

describe("authorizeUrl", () => {
  it("asks for an S256 PKCE challenge and no scopes", () => {
    const url = new URL(
      authorizeUrl({ clientId: "c", redirectUri: "https://d/cb", state: "s", codeChallenge: "x" }),
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.has("scope")).toBe(false);
  });
});

describe("githubDashboard", () => {
  it("exchanges the code with the verifier and the client secret in the body", async () => {
    const { fetch, calls } = fakeFetch({
      "/login/oauth/access_token": { body: { access_token: "gho_1", expires_in: 28800 } },
    });
    const github = githubDashboard({ fetch });
    expect(
      await github.exchangeCode({
        clientId: "c",
        clientSecret: "s",
        code: "k",
        redirectUri: "https://d/cb",
        verifier: "v",
      }),
    ).toEqual({ token: "gho_1", expiresInSeconds: 28800 });
    expect(JSON.parse(calls[0]?.init.body as string)).toMatchObject({
      client_secret: "s",
      code_verifier: "v",
    });
  });

  it("treats GitHub's error reply as no token", async () => {
    const { fetch } = fakeFetch({
      "/login/oauth/access_token": { body: { error: "bad_verification_code" } },
    });
    const github = githubDashboard({ fetch });
    expect(
      await github.exchangeCode({
        clientId: "c",
        clientSecret: "s",
        code: "k",
        redirectUri: "r",
        verifier: "v",
      }),
    ).toBeUndefined();
  });

  it("reads the person's role from active memberships only", async () => {
    const { fetch } = fakeFetch({
      "/user/memberships/orgs/acme": { body: { state: "active", role: "member" } },
      "/user/memberships/orgs/owned": { body: { state: "active", role: "admin" } },
      "/user/memberships/orgs/pending": { body: { state: "pending", role: "admin" } },
    });
    const github = githubDashboard({ fetch });
    expect(await github.orgRole("t", "acme")).toBe("member");
    expect(await github.orgRole("t", "owned")).toBe("admin");
    expect(await github.orgRole("t", "pending")).toBe("none");
    expect(await github.orgRole("t", "nope")).toBe("none");
  });

  it("lists the repositories of allowed owners' installations only, with the person's token", async () => {
    const { fetch, calls } = fakeFetch({
      "/user/installations?per_page=100": {
        body: {
          installations: [
            { id: 1, account: { login: "Acme" } },
            { id: 2, account: { login: "elsewhere" } },
          ],
        },
      },
      "/user/installations/1/repositories?per_page=100&page=1": {
        body: {
          total_count: 2,
          repositories: [
            { full_name: "Acme/Web", permissions: { pull: true, push: false } },
            { full_name: "Acme/API", permissions: { pull: true, push: true } },
          ],
        },
      },
      "/user/installations/2/repositories?per_page=100&page=1": {
        body: { total_count: 1, repositories: [{ full_name: "elsewhere/x" }] },
      },
    });
    const github = githubDashboard({ fetch });
    expect(await github.visibleRepos("gho_user", new Set(["acme"]), 10)).toEqual({
      repos: ["acme/api", "acme/web"],
      writeRepos: ["acme/api"],
    });
    expect(calls.some((call) => call.url.includes("/installations/2/"))).toBe(false);
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer gho_user");
  });

  it("throws an error that holds neither the token nor the reply", async () => {
    const { fetch } = fakeFetch({ "/user": { status: 500, body: { message: "gho_secret" } } });
    const github = githubDashboard({ fetch });
    await expect(github.login("gho_secret")).rejects.toThrow(
      /^GitHub refused reading the signed-in user \(HTTP 500\)\.$/,
    );
    await expect(github.identity("gho_secret")).rejects.toThrow(
      /^GitHub refused reading the signed-in user \(HTTP 500\)\.$/,
    );
  });

  it("reads the person's numeric user ID with their login (NIC-1231)", async () => {
    const { fetch } = fakeFetch({ "/user": { body: { login: "Alice", id: 4242, name: "A" } } });
    const github = githubDashboard({ fetch });
    expect(await github.identity("gho_user")).toEqual({ login: "Alice", id: 4242 });
  });
});

describe("membership (NIC-1140)", () => {
  const PATH = "/user/memberships/orgs/acme";
  const ask = (route: { status?: number; body: unknown; headers?: Record<string, string> }) =>
    githubDashboard({ fetch: fakeFetch({ [PATH]: route }).fetch }).membership("t", "acme");

  it("reads an active membership", async () => {
    expect(await ask({ body: { state: "active", role: "member" } })).toBe("member");
    expect(await ask({ body: { state: "pending", role: "member" } })).toBe("none");
  });

  it("says when the token can't be shown membership", async () => {
    // A classic token with only repo: GitHub hides the membership.
    expect(await ask({ status: 404, body: {}, headers: { "x-oauth-scopes": "repo" } })).toBe(
      "unreadable",
    );
    // A 403 to a classic token whose scopes lack an org scope.
    expect(await ask({ status: 403, body: {}, headers: { "x-oauth-scopes": "repo" } })).toBe(
      "unreadable",
    );
  });

  it("passes on any other 403 as GitHub's refusal, with its message", async () => {
    const allowList = {
      status: 403,
      body: { message: "the `acme` organization has an IP allow list enabled" },
    };
    // A fine-grained token (no scopes header), or a classic one that has read:org.
    for (const headers of [{}, { "x-oauth-scopes": "repo, read:org" }]) {
      await expect(ask({ ...allowList, headers })).rejects.toMatchObject({
        status: 403,
        githubMessage: "the `acme` organization has an IP allow list enabled",
      });
    }
  });

  it("takes the user scope as able to read memberships", async () => {
    expect(await ask({ status: 404, body: {}, headers: { "x-oauth-scopes": "repo, user" } })).toBe(
      "none",
    );
    const refused = {
      status: 403,
      body: { message: "no" },
      headers: { "x-oauth-scopes": "repo, user" },
    };
    await expect(ask(refused)).rejects.toMatchObject({ status: 403 });
  });

  it("is none when the token could see a membership and there isn't one", async () => {
    expect(
      await ask({ status: 404, body: {}, headers: { "x-oauth-scopes": "repo, read:org" } }),
    ).toBe("none");
    expect(await ask({ status: 404, body: {} })).toBe("none");
  });

  it("passes on SAML single sign-on and rate limits", async () => {
    await expect(
      ask({ status: 403, body: {}, headers: { "x-github-sso": "required" } }),
    ).rejects.toMatchObject({ sso: true });
    await expect(
      ask({ status: 403, body: {}, headers: { "x-ratelimit-remaining": "0" } }),
    ).rejects.toMatchObject({ rateLimited: true });
  });
});

describe("accountRole and tokenAccount (NIC-2499)", () => {
  const PATH = "/user/memberships/orgs/acme";
  const ask = async (route: {
    status?: number;
    body: unknown;
    headers?: Record<string, string>;
  }) => {
    const { fetch, calls } = fakeFetch({ [PATH]: route });
    const answer = await githubDashboard({ fetch }).accountRole("t", "acme");
    expect(calls).toHaveLength(1);
    return answer;
  };

  it("gives the role and the organization's ID from one answer", async () => {
    const organization = { login: "acme", id: 5001 };
    expect(await ask({ body: { state: "active", role: "admin", organization } })).toEqual({
      role: "admin",
      accountId: 5001,
    });
    expect(await ask({ body: { state: "active", role: "member", organization } })).toEqual({
      role: "member",
      accountId: 5001,
    });
  });

  it("gives no ID without an active membership", async () => {
    const organization = { login: "acme", id: 5001 };
    expect(await ask({ body: { state: "pending", role: "admin", organization } })).toEqual({
      role: "none",
    });
    expect(await ask({ status: 404, body: {} })).toEqual({ role: "none" });
    const headers = { "x-oauth-scopes": "repo" };
    expect(await ask({ status: 404, body: {}, headers })).toEqual({ role: "unreadable" });
    // A 403 says why.
    expect(await ask({ status: 403, body: { message: "no scope" }, headers })).toEqual({
      role: "unreadable",
      refusal: "no scope",
    });
  });

  it("leaves out an ID that can't be used", async () => {
    const unusable = [undefined, null, {}, { id: "5001" }, { id: 0 }, { id: 1.5 }, { id: 2 ** 60 }];
    for (const organization of unusable) {
      expect(await ask({ body: { state: "active", role: "admin", organization } })).toEqual({
        role: "admin",
      });
    }
  });

  it("gives the token's login and user ID from one answer", async () => {
    const account = (body: unknown) =>
      githubDashboard({ fetch: fakeFetch({ "/user": { body } }).fetch }).tokenAccount("t");
    expect(await account({ login: "Alice", id: 4242 })).toEqual({
      login: "Alice",
      accountId: 4242,
    });
    expect(await account({ login: "Alice", id: "4242" })).toEqual({ login: "Alice" });
    expect(await account({ login: "Alice" })).toEqual({ login: "Alice" });
  });
});

describe("orgWriteScope (NIC-1414)", () => {
  const scoped = async (scopes: string | undefined) => {
    const github = githubDashboard({
      fetch: fakeFetch({
        "/user": {
          body: { login: "olga" },
          ...(scopes === undefined ? {} : { headers: { "x-oauth-scopes": scopes } }),
        },
      }).fetch,
    });
    return github.orgWriteScope?.("t");
  };

  it("is true only for a classic or OAuth token with admin:org or write:org", async () => {
    expect(await scoped("repo, admin:org")).toBe(true);
    expect(await scoped("write:org")).toBe(true);
    // `gh auth token`'s default scopes, or none, can read membership and no more.
    expect(await scoped("gist, read:org, repo, workflow")).toBe(false);
    expect(await scoped("")).toBe(false);
    // A fine-grained or App token: no scopes header, so its permissions aren't shown.
    expect(await scoped(undefined)).toBe(false);
  });

  it("refuses a token GitHub rejects", async () => {
    const github = githubDashboard({
      fetch: fakeFetch({ "/user": { status: 401, body: {} } }).fetch,
    });
    await expect(github.orgWriteScope?.("t")).rejects.toThrow("HTTP 401");
  });
});

describe("repoAccess", () => {
  const reply = (
    permissions: Record<string, boolean>,
    scopes: string | undefined,
    isPrivate = true,
  ) =>
    githubDashboard({
      fetch: fakeFetch({
        "/repos/acme/app": {
          body: { private: isPrivate, permissions },
          ...(scopes === undefined ? {} : { headers: { "x-oauth-scopes": scopes } }),
        },
      }).fetch,
    });

  it("gives write only when the person may write and the token's scopes allow it", async () => {
    const writer = { pull: true, push: true };
    expect(await reply(writer, "gist, read:org, repo").repoAccess("t", "acme/app")).toBe("write");
    expect(await reply({ pull: true, maintain: true }, "repo").repoAccess("t", "acme/app")).toBe(
      "write",
    );
    // public_repo is enough for a public repository only.
    expect(await reply(writer, "public_repo", false).repoAccess("t", "acme/app")).toBe("write");
    expect(await reply(writer, "public_repo", true).repoAccess("t", "acme/app")).toBe(
      "token-read-only",
    );
    // A classic token with no scopes, or a fine-grained token (no scopes header).
    expect(await reply(writer, "").repoAccess("t", "acme/app")).toBe("token-read-only");
    expect(await reply(writer, undefined).repoAccess("t", "acme/app")).toBe("token-read-only");
    expect(await reply({ pull: true }, "repo").repoAccess("t", "acme/app")).toBe("read");
    expect(await reply({}, "repo").repoAccess("t", "acme/app")).toBe("none");
  });

  it("is none when GitHub doesn't show the repository to the token", async () => {
    const github = githubDashboard({ fetch: fakeFetch({}).fetch });
    expect(await github.repoAccess("t", "acme/app")).toBe("none");
  });

  it("refuses a token GitHub rejects", async () => {
    const github = githubDashboard({
      fetch: fakeFetch({ "/repos/acme/app": { status: 401, body: {} } }).fetch,
    });
    await expect(github.repoAccess("t", "acme/app")).rejects.toThrow("HTTP 401");
  });

  it("says when GitHub asks for SAML single sign-on, or can't be reached", async () => {
    const sso = githubDashboard({
      fetch: fakeFetch({
        "/repos/acme/app": {
          status: 403,
          body: {},
          headers: { "x-github-sso": "required; url=https://github.com/orgs/acme/sso" },
        },
      }).fetch,
    });
    await expect(sso.repoAccess("t", "acme/app")).rejects.toMatchObject({
      status: 403,
      sso: true,
    });
    const down = githubDashboard({
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(down.repoAccess("t", "acme/app")).rejects.toMatchObject({ status: 0 });
  });

  it("doesn't follow a redirect, and says the repository moved", async () => {
    const { fetch, calls } = fakeFetch({
      "/repos/acme/app": {
        status: 301,
        body: {},
        headers: { location: "https://api.github.com/repositories/1" },
      },
    });
    await expect(githubDashboard({ fetch }).repoAccess("t", "acme/app")).rejects.toMatchObject({
      status: 301,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.redirect).toBe("manual");
  });

  it("tells GitHub's rate limit from a refusal", async () => {
    const limited = githubDashboard({
      fetch: fakeFetch({
        "/repos/acme/app": {
          status: 403,
          body: {},
          headers: { "x-ratelimit-remaining": "0" },
        },
      }).fetch,
    });
    await expect(limited.repoAccess("t", "acme/app")).rejects.toMatchObject({
      status: 403,
      rateLimited: true,
    });
    // A secondary limit can come with neither header: its message says so.
    const secondary = githubDashboard({
      fetch: fakeFetch({
        "/repos/acme/app": {
          status: 403,
          body: { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
          headers: { "x-ratelimit-remaining": "4000" },
        },
      }).fetch,
    });
    await expect(secondary.repoAccess("t", "acme/app")).rejects.toMatchObject({
      rateLimited: true,
    });
    const refused = githubDashboard({
      fetch: fakeFetch({
        "/repos/acme/app": { status: 403, body: {}, headers: { "x-ratelimit-remaining": "4000" } },
      }).fetch,
    });
    await expect(refused.repoAccess("t", "acme/app")).rejects.toMatchObject({
      rateLimited: false,
    });
  });
});

describe("a pull request's head (NIC-1244)", () => {
  it("reads the PR's head commit with the person's token, and refuses one that isn't a SHA", async () => {
    const HEAD = "a".repeat(40);
    const { fetch, calls } = fakeFetch({
      "/repos/acme/app/pulls/7": {
        body: { head: { sha: HEAD }, state: "open", merged: false },
      },
      "/repos/acme/app/pulls/9": {
        body: { head: { sha: "main`" }, state: "open", merged: false },
      },
      "/repos/acme/app/pulls/10": {
        body: { head: { sha: HEAD }, state: "closed", merged: false },
      },
      "/repos/acme/app/pulls/11": {
        body: { head: { sha: HEAD }, state: "closed", merged: true },
      },
    });
    const github = githubDashboard({ fetch });
    const read = (number: number) => github.pullHead?.("ghp_person", "acme/app", number);
    expect(await read(7)).toEqual({ headSha: HEAD, state: "open" });
    expect(calls).toHaveLength(1);
    expect(await read(10)).toEqual({ headSha: HEAD, state: "closed" });
    expect(await read(11)).toEqual({ headSha: HEAD, state: "merged" });
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer ghp_person");
    await expect(github.pullHead?.("ghp_person", "acme/app", 9)).rejects.toThrow();
    // No such PR, or an issue's number: GitHub's own 404.
    await expect(read(8)).rejects.toMatchObject({ status: 404 });
  });
});

describe("a pull request's commits (NIC-1284)", () => {
  it("gives its head, base and merge base, with the person's token (NIC-2369)", async () => {
    const [head, base, mergeBase] = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
    const pull = { body: { head: { sha: head }, base: { sha: base } } };
    const { fetch, calls } = fakeFetch({
      "/repos/acme/app/pulls/7": pull,
      [`/repos/acme/app/compare/${base}...${head}?per_page=1`]: {
        body: { merge_base_commit: { sha: mergeBase } },
      },
      "/repos/acme/gone/pulls/7": pull,
    });
    const github = githubDashboard({ fetch });
    const commits = { headSha: head, baseSha: base, mergeBase };
    expect(await github.pullCommits?.("ghp_person", "acme/app", 7)).toEqual(commits);
    for (const { init } of calls) {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer ghp_person");
    }
    // Commits that can't be compared are an error, never a plan for another diff.
    await expect(github.pullCommits?.("ghp_person", "acme/gone", 7)).rejects.toThrow();
  });
});

describe("decline.blocking_by reads (NIC-1203)", () => {
  it("resolves the branch as a branch and reads the config at that commit, with the person's token", async () => {
    const TIP = "1".repeat(40);
    const config = Buffer.from("decline:\n  blocking_by: [bob]\n").toString("base64");
    const { fetch, calls } = fakeFetch({
      "/repos/acme/app/pulls/7": {
        body: { base: { ref: "main", repo: { default_branch: "main" } } },
      },
      "/repos/acme/app/git/ref/heads/main": { body: { object: { sha: TIP } } },
      [`/repos/acme/app/contents/.lgtmoose.yaml?ref=${TIP}`]: {
        body: { content: config, encoding: "base64" },
      },
    });
    const github = githubDashboard({ fetch });
    expect(await github.pullBase?.("ghp_person", "acme/app", 7)).toEqual({
      baseRef: "main",
      defaultBranch: "main",
    });
    expect(await github.branchTip?.("ghp_person", "acme/app", "main")).toBe(TIP);
    expect(await github.configAt?.("ghp_person", "acme/app", TIP)).toContain("blocking_by");
    expect(calls.map(({ init }) => new Headers(init.headers).get("authorization"))).toEqual([
      "Bearer ghp_person",
      "Bearer ghp_person",
      "Bearer ghp_person",
    ]);
    // No config: none. A PR or branch it can't read: an error, so the author isn't allowed.
    expect(await github.configAt?.("ghp_person", "acme/app", "2".repeat(40))).toBeUndefined();
    await expect(github.pullBase?.("ghp_person", "acme/app", 8)).rejects.toThrow();
    await expect(github.branchTip?.("ghp_person", "acme/app", "gone")).rejects.toThrow();
  });

  it("throws GitHub's status when it refuses the config, before reading anything", async () => {
    const TIP = "1".repeat(40);
    const refusing = (status: number) =>
      githubDashboard({
        fetch: fakeFetch({
          [`/repos/acme/app/contents/.lgtmoose.yaml?ref=${TIP}`]: { status, body: {} },
        }).fetch,
      });
    for (const status of [401, 403, 500]) {
      await expect(refusing(status).configAt?.("t", "acme/app", TIP)).rejects.toMatchObject({
        status,
      });
    }
  });
});
