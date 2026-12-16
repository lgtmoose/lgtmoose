import type { CloudFormationCustomResourceEvent } from "aws-lambda";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  announceToAlertChannel,
  createMigrateHandler,
  restorePauseText,
  type MigrateDeps,
} from "./migrate-lambda.js";

const run = (e: CloudFormationCustomResourceEvent, d: MigrateDeps) => createMigrateHandler(d)(e);

const secret = JSON.stringify({
  host: "db.local",
  port: 5432,
  username: "coworker",
  password: "pw",
});

function event(
  type: "Create" | "Update" | "Delete",
  props: Record<string, string> = {},
  oldProps: Record<string, string> = {},
): CloudFormationCustomResourceEvent {
  return {
    RequestType: type,
    ResourceProperties: { ServiceToken: "token", migrationsHash: "abc", ...props },
    // CloudFormation sends old properties only on an update.
    ...(type === "Update"
      ? { OldResourceProperties: { ServiceToken: "token", migrationsHash: "abc", ...oldProps } }
      : {}),
  } as unknown as CloudFormationCustomResourceEvent;
}

function deps(value: string | undefined = secret) {
  const migrate = vi.fn<MigrateDeps["migrate"]>(async () => undefined);
  const pause = vi.fn<MigrateDeps["pause"]>(async () => "paused");
  const announce = vi.fn<MigrateDeps["announce"]>(async () => undefined);
  return {
    readSecret: async () => value,
    migrate,
    migrationsFolder: "/m",
    pause,
    announce,
  } satisfies MigrateDeps;
}

describe("the coworker's migration handler", () => {
  beforeEach(() => {
    vi.stubEnv("COWORKER_DATABASE_SECRET_ARN", "arn:secret");
    vi.stubEnv("COWORKER_DATABASE_NAME", "coworker");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["Create", "Update"] as const)("migrates over TLS on %s", async (type) => {
    const d = deps();
    const result = await run(event(type), d);
    expect(d.migrate).toHaveBeenCalledWith(
      {
        host: "db.local",
        port: 5432,
        user: "coworker",
        password: "pw",
        database: "coworker",
        ssl: { rejectUnauthorized: true },
      },
      "/m",
    );
    expect(result).toEqual({
      PhysicalResourceId: "lgtmoose-coworker-migrations",
      Data: { MigrationsHash: "abc" },
    });
  });

  it("leaves the database alone on Delete", async () => {
    const d = deps();
    await run(event("Delete"), d);
    expect(d.migrate).not.toHaveBeenCalled();
  });

  it("fails without its settings or a secret value, so the deploy fails", async () => {
    await expect(run(event("Create"), deps(""))).rejects.toThrow("no value");
    vi.stubEnv("COWORKER_DATABASE_NAME", "");
    await expect(run(event("Create"), deps())).rejects.toThrow("must be set");
  });

  it("pauses a database restored from a snapshot once migrated, before functions move (NIC-1739)", async () => {
    const d = deps();
    const restored = {
      restoredFromSnapshot: "coworker-restore-2026-12-12-0930",
      databaseEndpoint: "new",
    };
    await run(event("Update", restored, { databaseEndpoint: "old" }), d);
    expect(d.pause).toHaveBeenCalledWith(
      expect.objectContaining({ host: "db.local", database: "coworker" }),
      "coworker-restore-2026-12-12-0930",
    );
    expect(d.migrate.mock.invocationCallOrder[0]).toBeLessThan(
      d.pause.mock.invocationCallOrder[0]!,
    );
    const created = deps();
    await run(event("Create", restored), created);
    expect(created.pause).toHaveBeenCalledOnce();
  });

  it("tells the alert channel once it paused a restored database, naming the snapshot (NIC-1798)", async () => {
    const d = deps();
    const restored = { restoredFromSnapshot: "coworker-restore-0930", databaseEndpoint: "new" };
    await run(event("Update", restored, { databaseEndpoint: "old" }), d);
    expect(d.announce).toHaveBeenCalledExactlyOnceWith(restorePauseText("coworker-restore-0930"));
    expect(d.pause.mock.invocationCallOrder[0]).toBeLessThan(
      d.announce.mock.invocationCallOrder[0]!,
    );
    expect(restorePauseText("coworker-restore-0930")).toContain("`coworker-restore-0930`");
    expect(restorePauseText("coworker-restore-0930")).toContain("`/coworker resume`");
  });

  it("posts nothing when it kept a pause the database held, or paused nothing (NIC-1798)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const kept = deps();
      kept.pause.mockResolvedValueOnce("kept");
      await run(event("Create", { restoredFromSnapshot: "s", databaseEndpoint: "new" }), kept);
      expect(kept.announce).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
    const plain = deps();
    await run(event("Update", { databaseEndpoint: "new" }, { databaseEndpoint: "old" }), plain);
    expect(plain.announce).not.toHaveBeenCalled();
  });

  it("goes on with the deploy when the notice can't be posted, and logs why (NIC-1798)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const d = deps();
      d.announce.mockRejectedValueOnce(new Error("channel_not_found"));
      const result = await run(
        event("Create", { restoredFromSnapshot: "s", databaseEndpoint: "new" }),
        d,
      );
      expect(result).toMatchObject({ PhysicalResourceId: "lgtmoose-coworker-migrations" });
      expect(warn).toHaveBeenCalledWith(
        "coworker: couldn't post the restore pause to the alert channel",
        { error: "Error: channel_not_found" },
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves a database it already paused for the snapshot alone, posting nothing, as on a rollback (NIC-1803)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const d = deps();
      d.pause.mockResolvedValueOnce("handled");
      // A rollback after restoring again: back to the snapshot and database the stack had.
      await run(
        event(
          "Update",
          { restoredFromSnapshot: "coworker-a", databaseEndpoint: "live" },
          { restoredFromSnapshot: "coworker-b", databaseEndpoint: "failed" },
        ),
        d,
      );
      expect(d.pause).toHaveBeenCalledWith(expect.anything(), "coworker-a");
      expect(d.announce).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        "coworker: this database was already paused for this snapshot, so it isn't a new restore (a rollback onto it, or a rerun); left its pause as it is",
        { snapshot: "coworker-a" },
      );
    } finally {
      log.mockRestore();
    }
  });

  it("logs a pause the restored database already held, and keeps it (NIC-1739)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const d = deps();
      d.pause.mockResolvedValueOnce("kept");
      await run(event("Create", { restoredFromSnapshot: "s", databaseEndpoint: "new" }), d);
      expect(log).toHaveBeenCalledWith(
        "coworker: the database restored from a snapshot was already paused, by the snapshot or an earlier run; kept that pause (the admin page says whose)",
        { snapshot: "s" },
      );
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ["a deploy without a restore", { databaseEndpoint: "new" }, { databaseEndpoint: "old" }],
    [
      "the first deploy after this change on a database restored before it",
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "same" },
      { databaseEndpoint: "same" },
    ],
    [
      "the rollback of a failed first restore",
      { databaseEndpoint: "old" },
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "new" },
    ],
    [
      "a later deploy on the same restored database",
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "same" },
      { restoredFromSnapshot: "coworker-restore-2026-12-12-0930", databaseEndpoint: "same" },
    ],
  ])("doesn't pause on %s (NIC-1739)", async (_name, props, oldProps) => {
    const d = deps();
    await run(event("Update", props, oldProps), d);
    expect(d.migrate).toHaveBeenCalledOnce();
    expect(d.pause).not.toHaveBeenCalled();
  });

  it("fails the deploy when the pause fails, so no function moves to an unpaused database (NIC-1739)", async () => {
    const d = deps();
    d.pause.mockRejectedValueOnce(new Error("no table"));
    const restored = { restoredFromSnapshot: "s", databaseEndpoint: "new" };
    await expect(run(event("Create", restored), d)).rejects.toThrow("no table");
  });

  it("fails the deploy when a migration fails", async () => {
    const d = deps();
    d.migrate.mockRejectedValueOnce(new Error("bad migration"));
    await expect(run(event("Update"), d)).rejects.toThrow("bad migration");
  });
});

describe("announceToAlertChannel (NIC-1798)", () => {
  const env = { COWORKER_ALERT_CHANNEL: "C0ALERTS", COWORKER_CHAT_SECRET_ARN: "arn:chat" };

  function slack() {
    const requests: { url: string; authorization: string | null; body: string }[] = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      requests.push({
        url,
        authorization: new Headers(init.headers).get("authorization"),
        body: init.body instanceof URLSearchParams ? init.body.toString() : "",
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    return { requests, doFetch };
  }

  it("posts the text to the alert channel with the chat secret's bot token", async () => {
    const { requests, doFetch } = slack();
    const reads: string[] = [];
    const readSecret = async (arn: string) => {
      reads.push(arn);
      return JSON.stringify({ slack: { botToken: "xoxb-1" } });
    };
    await announceToAlertChannel("paused", readSecret, env, doFetch);
    expect(reads).toEqual(["arn:chat"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(requests[0]!.authorization).toBe("Bearer xoxb-1");
    expect(new URLSearchParams(requests[0]!.body).get("channel")).toBe("C0ALERTS");
    expect(new URLSearchParams(requests[0]!.body).get("text")).toBe("paused");
  });

  it("only logs the text, reading no secret, without a channel or the chat secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const { requests, doFetch } = slack();
      const readSecret = vi.fn(async () => "{}");
      await announceToAlertChannel("paused", readSecret, {}, doFetch);
      await announceToAlertChannel(
        "paused",
        readSecret,
        { COWORKER_ALERT_CHANNEL: "C0ALERTS" },
        doFetch,
      );
      expect(readSecret).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
      expect(log).toHaveBeenCalledWith(
        "coworker: no alert channel to tell about the restore pause",
        {
          text: "paused",
        },
      );
    } finally {
      log.mockRestore();
    }
  });

  it("throws without quoting the secret when it has no bot token or isn't JSON", async () => {
    const { requests, doFetch } = slack();
    await expect(
      announceToAlertChannel(
        "paused",
        async () => '{"slack":{"signingSecret":"s3cret"}}',
        env,
        doFetch,
      ),
    ).rejects.toThrow(/^the coworker's chat secret has no slack.botToken$/);
    await expect(
      announceToAlertChannel("paused", async () => "s3cret", env, doFetch),
    ).rejects.toThrow(/^the coworker's chat secret is not JSON$/);
    expect(requests).toEqual([]);
  });
});
