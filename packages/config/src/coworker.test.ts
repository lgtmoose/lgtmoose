import { describe, expect, it } from "vitest";

import { coworkerSchema, coworkerWarnings } from "./coworker.js";

const model = {
  id: "test-model",
  pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheWritePerMTok: 5, cacheReadPerMTok: 0.2 },
};

describe("coworkerSchema", () => {
  it("is off with a $100 monthly cap by default", () => {
    expect(coworkerSchema.parse({})).toMatchObject({
      enabled: false,
      monthlyCapUsd: 100,
      auditRetentionDays: 90,
      sources: [],
      allowedTools: [],
      writes: { allow: [], approvalMinutes: 60, undoMinutes: 10, perPersonPerSourcePerHour: 30 },
    });
  });

  it("keeps the audit log between a day and 100 years, in whole days", () => {
    expect(coworkerSchema.safeParse({ auditRetentionDays: 30 }).success).toBe(true);
    for (const days of [0, 36_501, 1.5]) {
      expect(coworkerSchema.safeParse({ auditRetentionDays: days }).success).toBe(false);
    }
  });

  it("takes a Slack channel id for spend alerts, and has none by default", () => {
    expect(coworkerSchema.parse({}).alertChannel).toBeUndefined();
    expect(coworkerSchema.parse({ alertChannel: "C0123ABCD" }).alertChannel).toBe("C0123ABCD");
    for (const channel of ["#alerts", "c0123abcd", "U0123ABCD", ""]) {
      expect(coworkerSchema.safeParse({ alertChannel: channel }).success).toBe(false);
    }
  });

  it("takes Slack user ids as admins, and has none by default (NIC-1633)", () => {
    expect(coworkerSchema.parse({}).admins).toEqual([]);
    expect(coworkerSchema.parse({ admins: ["U0123ABCD", "W0123ABCD"] }).admins).toEqual([
      "U0123ABCD",
      "W0123ABCD",
    ]);
    for (const user of ["@ana", "u0123abcd", "C0123ABCD", ""]) {
      expect(coworkerSchema.safeParse({ admins: [user] }).success).toBe(false);
    }
  });

  it("fills the model's defaults: the team's API key, medium effort", () => {
    expect(coworkerSchema.parse({ enabled: true, model }).model).toMatchObject({
      provider: "anthropic",
      effort: "medium",
      maxTokens: 16_000,
    });
  });

  it("needs a model when enabled", () => {
    const result = coworkerSchema.safeParse({ enabled: true });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["model"]);
  });

  it("refuses a turn cost cap above the monthly cap", () => {
    const result = coworkerSchema.safeParse({ monthlyCapUsd: 5, caps: { maxCostUsd: 6 } });
    expect(result.error?.issues[0]?.path).toEqual(["caps", "maxCostUsd"]);
  });

  it("takes a routine's monthly cap, and refuses one that isn't above 0", () => {
    expect(coworkerSchema.parse({ routineMonthlyCapUsd: 1 }).routineMonthlyCapUsd).toBe(1);
    expect(coworkerSchema.safeParse({ routineMonthlyCapUsd: 0 }).success).toBe(false);
  });

  it("refuses a source listed twice, and a source that isn't https", () => {
    const url = "https://mcp.example.com/mcp";
    expect(
      coworkerSchema.safeParse({
        sources: [
          { name: "github", url },
          { name: "github", url },
        ],
      }).error?.issues[0]?.path,
    ).toEqual(["sources", 1, "name"]);
    expect(
      coworkerSchema.safeParse({ sources: [{ name: "linear", url: "http://mcp.example.com" }] })
        .success,
    ).toBe(false);
  });

  it("takes a custom MCP source with a name the team picks, read per person (NIC-1871)", () => {
    const url = "https://mcp.acme.example/mcp";
    const parsed = coworkerSchema.parse({
      sources: [
        { name: "github", url },
        { name: "acme", url, auth: "per-person" },
      ],
    });
    expect(parsed.sources).toEqual([
      { name: "github", url },
      { name: "acme", url, auth: "per-person" },
    ]);
  });

  it("refuses a custom source without per-person auth, with a taken or odd name, or on http", () => {
    const url = "https://mcp.acme.example/mcp";
    for (const source of [
      { name: "acme", url },
      { name: "acme", url, auth: "team" },
      { name: "github", url, auth: "per-person" },
      { name: "chat", url, auth: "per-person" },
      { name: "Acme", url, auth: "per-person" },
      { name: "acme_crm", url, auth: "per-person" },
      { name: "a", url, auth: "per-person" },
      { name: "acme", url: "http://mcp.acme.example/mcp", auth: "per-person" },
    ]) {
      expect(coworkerSchema.safeParse({ sources: [source] }).success, JSON.stringify(source)).toBe(
        false,
      );
    }
  });

  it("says what a source takes when it fits neither form (NIC-2339)", () => {
    const url = "https://mcp.acme.example/mcp";
    const message = (source: object) =>
      coworkerSchema.safeParse({ sources: [source] }).error?.issues[0]?.message;
    for (const source of [
      { name: "github" },
      { name: "GitHub", url },
      { name: "acme", url },
      { name: "github", url, auth: "per-person" },
    ]) {
      expect(message(source), JSON.stringify(source)).toContain('auth: "per-person"');
    }
    // A mistake inside one form still has its own text.
    expect(message({ name: "github", url: "http://mcp.example.com" })).toBe("use an https:// URL");
  });

  it("refuses a custom source listed twice", () => {
    const source = { name: "acme", url: "https://mcp.acme.example/mcp", auth: "per-person" };
    expect(coworkerSchema.safeParse({ sources: [source, source] }).error?.issues[0]?.path).toEqual([
      "sources",
      1,
      "name",
    ]);
  });

  it("takes allowed tools only as <source>__<tool>", () => {
    expect(coworkerSchema.safeParse({ allowedTools: ["github__get_issue"] }).success).toBe(true);
    expect(coworkerSchema.safeParse({ allowedTools: ["get_issue"] }).success).toBe(false);
  });
  it("takes writes for listed people, each tool once and also in allowedTools (NIC-1890)", () => {
    const allow = [{ tool: "linear__save_issue", people: ["U0ANA"] }];
    expect(
      coworkerSchema.parse({ allowedTools: ["linear__save_issue"], writes: { allow } }).writes,
    ).toEqual({ allow, approvalMinutes: 60, undoMinutes: 10, perPersonPerSourcePerHour: 30 });
    const issues = (writes: unknown, allowedTools = ["linear__save_issue"]) =>
      coworkerSchema.safeParse({ allowedTools, writes }).error?.issues.map((issue) => issue.path);
    expect(issues({ allow }, [])).toEqual([["writes", "allow", 0, "tool"]]);
    expect(issues({ allow: [...allow, ...allow] })).toEqual([["writes", "allow", 1, "tool"]]);
    // Every function gets the config in its 4 KB environment, so `writes` is held to 1 KB.
    const crowd = Array.from({ length: 80 }, (_, i) => `U${String(i).padStart(10, "0")}`);
    expect(issues({ allow: [{ tool: "linear__save_issue", people: crowd }] })).toEqual([
      ["writes"],
    ]);
    expect(issues({ allow: [{ tool: "linear__save_issue", people: [] }] })).toHaveLength(1);
    expect(issues({ allow: [{ tool: "linear__save_issue", people: ["ana"] }] })).toHaveLength(1);
    for (const approvalMinutes of [4, 1441, 2.5]) {
      expect(issues({ allow, approvalMinutes })).toHaveLength(1);
    }
    expect(issues({ allow, approvalMinutes: 5 })).toBeUndefined();
  });

  it("takes an undo tool for a write, of the same source and listed for the same people (NIC-1909)", () => {
    const allowedTools = ["github__add_labels", "github__remove_labels", "linear__save_issue"];
    const add = (undo?: string, people = ["U0ANA"]) => ({
      tool: "github__add_labels",
      people,
      ...(undo === undefined ? {} : { undo }),
    });
    const remove = { tool: "github__remove_labels", people: ["U0ANA", "U0BEN"] };
    const parsed = (allow: unknown[], extra: Record<string, unknown> = {}) =>
      coworkerSchema.safeParse({ allowedTools, writes: { allow, ...extra } });
    const paths = (allow: unknown[]) =>
      parsed(allow).error?.issues.map((issue) => [issue.path, issue.message]);

    const ok = parsed([add("github__remove_labels"), remove]);
    expect(ok.data?.writes).toEqual({
      allow: [add("github__remove_labels"), remove],
      approvalMinutes: 60,
      undoMinutes: 10,
      perPersonPerSourcePerHour: 30,
    });
    // No undo is fine: the write just can't be undone.
    expect(paths([add()])).toBeUndefined();

    const at = ["writes", "allow", 0, "undo"];
    expect(paths([add("github__add_labels")])).toEqual([[at, "a write can't undo itself"]]);
    expect(
      paths([add("linear__save_issue"), { tool: "linear__save_issue", people: ["U0ANA"] }]),
    ).toEqual([
      [at, 'undo "linear__save_issue" must be a tool of the same source as "github__add_labels"'],
    ]);
    expect(paths([add("github__close_issue")])).toEqual([
      [at, 'list "github__close_issue" in allowedTools too'],
    ]);
    // The undo is a write of its own, so everyone who may ask for the write may ask for it.
    expect(paths([add("github__remove_labels")])).toEqual([
      [
        at,
        'list "github__remove_labels" in writes for U0ANA too, who may ask for "github__add_labels"',
      ],
    ]);
    expect(paths([add("github__remove_labels", ["U0ANA", "U0CAL"]), remove])).toEqual([
      [
        at,
        'list "github__remove_labels" in writes for U0CAL too, who may ask for "github__add_labels"',
      ],
    ]);
    expect(parsed([add("not a tool")]).success).toBe(false);

    for (const undoMinutes of [0, 61, 1.5]) {
      expect(parsed([add()], { undoMinutes }).success).toBe(false);
    }
    expect(parsed([add()], { undoMinutes: 60 }).data?.writes.undoMinutes).toBe(60);
  });

  it("refuses a write on a custom source, which has no write token (NIC-2057)", () => {
    const parsed = (tool: string) =>
      coworkerSchema.safeParse({
        sources: [{ name: "acme", url: "https://mcp.acme.example/mcp", auth: "per-person" }],
        allowedTools: [tool],
        writes: { allow: [{ tool, people: ["U0ANA"] }] },
      });
    expect(parsed("acme__save_order").error?.issues).toMatchObject([
      {
        path: ["writes", "allow", 0, "tool"],
        message: '"acme__save_order" can\'t be a write: only tools of github, linear, sentry can',
      },
    ]);
    expect(parsed("sentry__update_issue").success).toBe(true);
  });

  it("takes an hourly limit on writes held for each source, 1 to 1,000, 30 by default (NIC-1915)", () => {
    const writes = (extra: Record<string, unknown>) =>
      coworkerSchema.safeParse({ writes: { allow: [], ...extra } });
    expect(writes({}).data?.writes.perPersonPerSourcePerHour).toBe(30);
    expect(writes({ perPersonPerSourcePerHour: 1 }).data?.writes.perPersonPerSourcePerHour).toBe(1);
    expect(writes({ perPersonPerSourcePerHour: 1000 }).data?.writes.perPersonPerSourcePerHour).toBe(
      1000,
    );
    for (const perPersonPerSourcePerHour of [0, 1001, 2.5, "30"]) {
      expect(writes({ perPersonPerSourcePerHour }).success).toBe(false);
    }
  });

  it("takes the database's storage maximum in whole GiB, 50 by default (NIC-1797)", () => {
    expect(coworkerSchema.parse({}).databaseMaxStorageGiB).toBe(50);
    expect(coworkerSchema.parse({ databaseMaxStorageGiB: 120 }).databaseMaxStorageGiB).toBe(120);
    // RDS needs it 10% above the 20 GiB a new database starts at, and caps gp3 at 64 TiB.
    for (const value of [21, 22.5, 0, -50, 65537, "100"]) {
      expect(coworkerSchema.safeParse({ databaseMaxStorageGiB: value }).success).toBe(false);
    }
  });

  it("takes an RDS DB snapshot identifier or ARN to restore from (NIC-1665)", () => {
    expect(coworkerSchema.parse({}).restoreFromSnapshot).toBeUndefined();
    for (const snapshot of [
      "coworker-before-incident",
      "arn:aws:rds:us-east-1:123456789012:snapshot:coworker-before-incident",
    ]) {
      expect(coworkerSchema.parse({ restoreFromSnapshot: snapshot }).restoreFromSnapshot).toBe(
        snapshot,
      );
    }
    for (const snapshot of [
      "",
      "1coworker",
      "coworker snapshot",
      "arn:aws:s3:::bucket",
      // An automated backup is deleted with its database, which the restore deletes.
      "rds:lgtmoose-coworker-database-2026-12-12-03-10",
      "arn:aws:rds:us-east-1:123456789012:snapshot:rds:lgtmoose-coworker-database-2026-12-12",
      "coworker-",
      "coworker--restore",
    ]) {
      expect(coworkerSchema.safeParse({ restoreFromSnapshot: snapshot }).success).toBe(false);
    }
    // An automated backup is told to copy it first; a malformed name, what a name looks like.
    const message = (snapshot: string) =>
      coworkerSchema
        .safeParse({ restoreFromSnapshot: snapshot })
        .error?.issues.map((i) => i.message);
    expect(message("rds:lgtmoose-coworker-database-2026-12-12")).toEqual([
      expect.stringMatching(/^copy an automated/),
    ]);
    expect(message("RDS:lgtmoose-coworker-database-2026-12-12")).toEqual([
      expect.stringMatching(/^copy an automated/),
    ]);
    expect(message("coworker-restore-")).toEqual([
      expect.stringMatching(/^use an RDS DB snapshot/),
    ]);
  });
});

describe("coworkerWarnings", () => {
  const warnings = (sources: string[], allowedTools: string[]) =>
    coworkerWarnings(
      coworkerSchema.parse({
        admins: ["U01ABCDEF"],
        sources: sources.map((name) => ({ name, url: "https://mcp.example.com/mcp" })),
        allowedTools,
      }),
    );

  it("says that nobody can be added with no admins (NIC-2352)", () => {
    expect(coworkerWarnings(coworkerSchema.parse({}))).toEqual([
      expect.stringMatching(/^coworker\.admins is empty: only an admin can add people/),
    ]);
  });

  it("names a tool with no source and a source with no tool, and nothing else (NIC-2216)", () => {
    expect(warnings([], [])).toEqual([]);
    expect(warnings(["linear"], ["linear__list_issues"])).toEqual([]);
    expect(warnings(["linear"], ["linaer__list_issues"])).toEqual([
      'coworker.allowedTools: "linaer__list_issues" does nothing: coworker.sources has no "linaer".',
      'coworker.sources: the coworker can\'t use "linear": coworker.allowedTools lists no "linear__" tool.',
    ]);
  });
});
