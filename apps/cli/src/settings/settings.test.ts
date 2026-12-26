import { describe, expect, it } from "vitest";
import { run } from "../cli.js";
import { TOKEN_HEADER, type FindingsDeps } from "../findings/findings.js";

const DASHBOARD = "https://d123.cloudfront.net";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function deps(reply: { status?: number; body: unknown }): { deps: FindingsDeps; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    deps: {
      loadConfig: async () => undefined,
      stacks: () => {
        throw new Error("not asked");
      },
      env: { LGTMOOSE_DASHBOARD_URL: DASHBOARD },
      githubToken: async () => "ghp_token_from_gh",
      async fetch(url, init) {
        calls.push({
          url,
          method: init.method ?? "GET",
          headers: init.headers as Record<string, string>,
          body: init.body === undefined ? undefined : JSON.parse(init.body as string),
        });
        return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
      },
      wait: {
        now: () => 0,
        sleep: () => Promise.reject(new Error("not waited")),
        trapSignals: () => () => {},
        progress: () => {},
      },
    },
  };
}

const LISTED = {
  settings: [
    {
      key: "budgets.monthlyUsd",
      value: 250,
      source: "database",
      default: null,
      description:
        "Most estimated model cost for the whole deployment per UTC calendar month, in USD.",
      updatedBy: "olga",
      updatedAt: "2026-12-09T10:00:00.000Z",
    },
    {
      key: "budgets.verifyPerRepoMonthlyUsd",
      value: 20,
      source: "file",
      default: 20,
      description: "Most runner compute for verify runs.",
    },
  ],
};

const settings = (argv: string[], given: ReturnType<typeof deps>) =>
  run(["settings", ...argv], { findingsDeps: async () => given.deps });

describe("lgtmoose settings", () => {
  it("lists every setting with its value and where it comes from", async () => {
    const given = deps({ body: LISTED });
    const result = await settings(["list"], given);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "budgets.monthlyUsd = 250 (database by olga)\nbudgets.verifyPerRepoMonthlyUsd = 20 (file)\n",
    );
    expect(given.calls).toEqual([
      {
        url: `${DASHBOARD}/api/settings`,
        method: "GET",
        headers: expect.objectContaining({ [TOKEN_HEADER]: "ghp_token_from_gh" }) as unknown,
        body: undefined,
      },
    ]);
    const json = await settings(["list", "--format", "json"], deps({ body: LISTED }));
    expect(JSON.parse(json.stdout)).toEqual(LISTED);
  });

  it("lists overrides the deployment ignores, with control characters out (NIC-1474)", async () => {
    const ignored = [
      {
        key: "providers.codex.models.standard",
        value: "gpt\u001b[2J\u202e-5",
        reason: "provider not in deploy file",
        updatedBy: "ol\u0007ga",
        updatedAt: "2026-12-09T10:00:00.000Z",
      },
      { key: "providers.codex.effort.\u001b]0;x\u0007deep", value: { a: 1 }, reason: "old\nnews" },
    ];
    const body = { ...LISTED, ignored };
    const { stdout } = await settings(["list"], deps({ body }));
    expect(stdout.split("\n").slice(2)).toEqual([
      'providers.codex.models.standard = "gpt\\u001b[2J -5" (ignored: provider not in deploy file; set by ol ga)',
      'providers.codex.effort. ]0;x deep = {"a":1} (ignored: old news)',
      "",
    ]);
    const json = await settings(["list", "--format", "json"], deps({ body }));
    for (const raw of ["\u001b", "\u0007", "\u202e"]) expect(json.stdout).not.toContain(raw);
    expect(JSON.parse(json.stdout)).toEqual(body);
  });

  it("gets one setting with its default and description", async () => {
    const result = await settings(["get", "budgets.monthlyUsd"], deps({ body: LISTED }));
    expect(result.stdout).toBe(
      [
        "budgets.monthlyUsd = 250 (database by olga)",
        "default: unset",
        "Most estimated model cost for the whole deployment per UTC calendar month, in USD.",
        "",
      ].join("\n"),
    );
    const missing = await settings(["get", "region"], deps({ body: LISTED }));
    expect(missing).toMatchObject({ exitCode: 1, stderr: "No runtime setting region.\n" });
  });

  it("sets a value as JSON with PUT, and unsets it with DELETE", async () => {
    const set = deps({ body: { key: "budgets.monthlyUsd", value: 300, source: "database" } });
    const result = await settings(["set", "budgets.monthlyUsd", "300"], set);
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "budgets.monthlyUsd = 300 (database)\n",
    });
    expect(set.calls[0]).toMatchObject({
      url: `${DASHBOARD}/api/settings/budgets.monthlyUsd`,
      method: "PUT",
      body: { value: 300 },
    });

    const unset = deps({ body: { key: "budgets.monthlyUsd", value: null, source: "file" } });
    const removed = await settings(["unset", "budgets.monthlyUsd"], unset);
    expect(removed.stdout).toBe("budgets.monthlyUsd = unset (file)\n");
    expect(unset.calls[0]).toMatchObject({ method: "DELETE", body: undefined });
  });

  it("passes on the dashboard's refusal, such as zod's message", async () => {
    const result = await settings(
      ["set", "budgets.monthlyUsd", "2000000"],
      deps({ status: 400, body: { error: "✖ Too big: expected number to be <=1000000" } }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/refused: ✖ Too big/);
  });

  it("refuses a value that isn't JSON, and a bad key, without calling the dashboard", async () => {
    const given = deps({ body: {} });
    expect((await settings(["set", "budgets.monthlyUsd", "lots"], given)).exitCode).toBe(1);
    expect((await settings(["unset", "budgets/../x"], given)).exitCode).toBe(1);
    expect((await settings(["set", "budgets.monthlyUsd"], given)).exitCode).toBe(1);
    expect(given.calls).toEqual([]);
  });

  it("unsets an ignored override of a setting a later release dropped (NIC-2102)", async () => {
    const key = "budgets.retiredUsd";
    const given = deps({ body: { key, value: null, source: "file", priceWarnings: [] } });
    expect(await settings(["unset", key], given)).toMatchObject({
      exitCode: 0,
      stdout: `${key} = unset (file)\n`,
    });
    expect(given.calls[0]).toMatchObject({
      method: "DELETE",
      url: `${DASHBOARD}/api/settings/${key}`,
    });
  });

  it("sets and unsets a provider's model per tier, whose id may have a hyphen (NIC-1469)", async () => {
    const key = "providers.claude-api.models.standard";
    const set = deps({ body: { key, value: "claude-sonnet-5", source: "database" } });
    const result = await settings(["set", key, '"claude-sonnet-5"'], set);
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: `${key} = "claude-sonnet-5" (database)\n`,
    });
    expect(set.calls[0]).toMatchObject({
      url: `${DASHBOARD}/api/settings/${key}`,
      method: "PUT",
      body: { value: "claude-sonnet-5" },
    });
    const unset = deps({ body: { key, value: "sonnet", source: "file" } });
    expect((await settings(["unset", key], unset)).stdout).toBe(`${key} = "sonnet" (file)\n`);
    expect(unset.calls[0]).toMatchObject({
      url: `${DASHBOARD}/api/settings/${key}`,
      method: "DELETE",
    });
  });

  it("warns when the change prices a billed tier for another model (NIC-1501)", async () => {
    const key = "providers.claude-api.models.standard";
    const message =
      "claude-api's standard tier runs opus, but its spend is priced as sonnet ($3 input, $15 output per million tokens). Set budgets.prices.standard to opus's price, or the spend caps count it at the wrong price.";
    const set = deps({
      body: {
        key,
        value: "opus",
        source: "database",
        priceWarnings: [
          { providerId: "claude-api", tier: "standard", model: "opus", message, created: true },
          // One an earlier change caused: not this change's to warn about.
          { providerId: "codex", tier: "fast", model: "gpt-5", message: "older", created: false },
        ],
      },
    });
    const result = await settings(["set", key, '"opus"'], set);
    expect(result).toEqual({
      exitCode: 0,
      stdout: `${key} = "opus" (database)\n`,
      stderr: `Warning: ${message}\n`,
    });
    const help = await settings(["--help"], deps({ body: {} }));
    expect(help.stdout).toContain("budgets.prices.<tier>");
  });

  it("warns of spend a change can run up (NIC-2606)", async () => {
    const set = deps({
      body: {
        key: "access.bots",
        value: "shared",
        source: "database",
        spendWarnings: [
          { key: "budgets.monthlyUsd", message: "older", created: false },
          { key: "access.bots", message: "Bots run on main.", created: true },
        ],
      },
    });
    const result = await settings(["set", "access.bots", '"shared"'], set);
    expect(result.stderr).toBe("Warning: Bots run on main.\n");
  });

  it("says in its help how to set a provider's settings", async () => {
    const help = await settings(["--help"], deps({ body: {} }));
    expect(help.stdout).toContain(
      "providers.<id>.<models|effort|thinkingTokens>.<fast|standard|deep>",
    );
    expect(help.stdout).toContain(`settings set providers.claude.effort.deep '"max"'`);
  });

  it("sets the command aliases as a list, and an access choice as a string (NIC-1470)", async () => {
    const aliases = deps({
      body: { key: "commandAliases", value: ["lgtmoose", "reviewer"], source: "database" },
    });
    const result = await settings(["set", "commandAliases", '["lgtmoose","reviewer"]'], aliases);
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: 'commandAliases = ["lgtmoose","reviewer"] (database)\n',
    });
    expect(aliases.calls[0]).toMatchObject({
      url: `${DASHBOARD}/api/settings/commandAliases`,
      method: "PUT",
      body: { value: ["lgtmoose", "reviewer"] },
    });
    const access = deps({
      body: { key: "access.whenMissing", value: "notify", source: "database" },
    });
    await settings(["set", "access.whenMissing", '"notify"'], access);
    expect(access.calls[0]).toMatchObject({
      url: `${DASHBOARD}/api/settings/access.whenMissing`,
      body: { value: "notify" },
    });
    const help = await settings(["--help"], deps({ body: {} }));
    expect(help.stdout).toContain("access.<whenMissing|whenLimited|bots>");
    expect(help.stdout).toContain(`settings set commandAliases '["lgtmoose"]'`);
    expect(help.stdout).toContain("settings set batchStaggerSeconds 0");
  });

  it("names the organization on every call with --org (NIC-2496)", async () => {
    const one = { key: "shadow", value: false, source: "database" };
    for (const [argv, body, path] of [
      [["list"], LISTED, "/api/settings"],
      [["get", "budgets.monthlyUsd"], LISTED, "/api/settings"],
      [["set", "shadow", "false"], one, "/api/settings/shadow"],
      [["unset", "shadow"], one, "/api/settings/shadow"],
    ] as const) {
      const given = deps({ body });
      expect((await settings([...argv, "--org", "acme"], given)).exitCode).toBe(0);
      expect(given.calls.map(({ url }) => url)).toEqual([`${DASHBOARD}${path}?org=acme`]);
    }
    // Sent as given: the dashboard refuses one that isn't a login, rather than it being dropped.
    for (const [org, sent] of [
      ["", ""],
      ["a&b/c", "a%26b%2Fc"],
    ] as const) {
      const given = deps({ status: 400, body: { error: "org isn't a GitHub login" } });
      expect((await settings(["list", `--org=${org}`], given)).exitCode).toBe(1);
      expect(given.calls[0]?.url).toBe(`${DASHBOARD}/api/settings?org=${sent}`);
    }
    expect((await settings(["--help"], deps({ body: {} }))).stdout).toContain("--org <login>");
  });
});
