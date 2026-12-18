import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  ListSecretsCommand,
  PutSecretValueCommand,
  RestoreSecretCommand,
  TagResourceCommand,
} from "@aws-sdk/client-secrets-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  awsVerifyEnvStore,
  keysTag,
  putEnvironment,
  secretsDirVerifyEnvStore,
  type VerifySecretsSender,
} from "./env-store.js";

/** A value: no tag, description or error may contain it. The CLI's tests drive these stores too. */
const SECRETS = ["hunter2-db-password"];

describe("the AWS store", () => {
  function sender(
    failures: Record<string, Error> = {},
    described: { Tags?: { Key: string; Value: string }[]; DeletedDate?: Date } = {},
  ) {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const client: VerifySecretsSender = {
      async send(command) {
        const name = command.constructor.name;
        sent.push({ name, input: command.input as Record<string, unknown> });
        const failure = failures[name];
        if (failure !== undefined) {
          delete failures[name];
          throw failure;
        }
        if (command instanceof ListSecretsCommand) {
          return {
            SecretList: [
              {
                Name: "lgtmoose/verify/acme/web/staging",
                Tags: [
                  { Key: "lgtmoose:keys", Value: "A B" },
                  { Key: "lgtmoose:key-count", Value: "3" },
                ],
                LastChangedDate: new Date("2026-12-01T00:00:00Z"),
              },
              // What the name filter can also return, as it isn't a strict prefix match: another
              // case, the words further in, and a deeper name. None is this repository's.
              { Name: "LGTMOOSE/verify/acme/web/qa" },
              { Name: "backup/lgtmoose/verify/acme/web/qa" },
              { Name: "lgtmoose/verify/acme/web/qa/old" },
            ],
          };
        }
        if (command instanceof DeleteSecretCommand) {
          return { DeletionDate: new Date("2026-12-15T10:00:00Z") };
        }
        if (command instanceof DescribeSecretCommand) return described;
        return {};
      },
    };
    return { client, sent };
  }

  const named = (name: string, message = name) => Object.assign(new Error(message), { name });

  it("creates the secret, tagged with names only, under the repository's lowercased prefix", async () => {
    const { client, sent } = sender();
    const store = awsVerifyEnvStore(client, "eu-west-1");
    expect(await store[putEnvironment]("Acme/Web", "staging", { A: SECRETS[0] ?? "" })).toEqual({
      outcome: "created",
    });
    expect(sent.map((s) => s.name)).toEqual([CreateSecretCommand.name]);
    const input = sent[0]?.input ?? {};
    expect(input.Name).toBe("lgtmoose/verify/acme/web/staging");
    expect(JSON.stringify(input.Tags)).not.toContain(SECRETS[0]);
    expect(String(input.Description)).not.toContain(SECRETS[0]);
    expect(input.Tags).toContainEqual({ Key: "lgtmoose:keys", Value: "A" });
    // No sign-in names: the login tag is still written, empty, so it replaces an earlier one.
    expect(input.Tags).toContainEqual({ Key: "lgtmoose:login-keys", Value: "" });
  });

  it("tags the VERIFY_LOGIN_ names on their own, cut to whole names as the names tag is", async () => {
    const { client, sent } = sender({ CreateSecretCommand: named("ResourceExistsException") });
    const filler = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`OTHER_VARIABLE_${i}`, "x"]),
    );
    const logins = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `VERIFY_LOGIN_ACCOUNT_${i}_PASSWORD`,
        SECRETS[0] ?? "",
      ]),
    );
    await awsVerifyEnvStore(client, "us-east-1")[putEnvironment]("acme/web", "qa", {
      ...filler,
      APP_VERIFY_LOGIN_X: "x",
      ...logins,
    });
    for (const command of [CreateSecretCommand.name, TagResourceCommand.name]) {
      const tags = sent.find((s) => s.name === command)?.input.Tags as {
        Key: string;
        Value: string;
      }[];
      const login = tags.find((t) => t.Key === "lgtmoose:login-keys")?.Value ?? "";
      expect(login.length).toBeLessThanOrEqual(256);
      const names = login.split(" ");
      expect(names.length).toBeGreaterThan(1);
      expect(names.every((name) => Object.hasOwn(logins, name))).toBe(true);
      expect(names).toEqual(Object.keys(logins).slice(0, names.length));
      expect(JSON.stringify(tags)).not.toContain(SECRETS[0]);
      // The names tag ran out on the other names before it reached these.
      expect(tags.find((t) => t.Key === "lgtmoose:keys")?.Value).not.toContain("VERIFY_LOGIN_");
    }
  });

  it("reads the login names with DescribeSecret only, from the login tag or else the names tag", async () => {
    const tagged = sender(
      {},
      {
        Tags: [
          { Key: "lgtmoose:keys", Value: "A VERIFY_LOGIN_OLD" },
          { Key: "lgtmoose:login-keys", Value: "VERIFY_LOGIN_EMAIL VERIFY_LOGIN_PASSWORD" },
        ],
      },
    );
    expect(
      await awsVerifyEnvStore(tagged.client, "us-east-1").loginNames("Acme/Web", "qa"),
    ).toEqual(["VERIFY_LOGIN_EMAIL", "VERIFY_LOGIN_PASSWORD"]);
    expect(tagged.sent).toEqual([
      { name: DescribeSecretCommand.name, input: { SecretId: "lgtmoose/verify/acme/web/qa" } },
    ]);
    // An empty login tag: none, even when the names tag has one.
    const none = sender(
      {},
      {
        Tags: [
          { Key: "lgtmoose:keys", Value: "VERIFY_LOGIN_OLD" },
          { Key: "lgtmoose:login-keys", Value: "" },
        ],
      },
    );
    expect(await awsVerifyEnvStore(none.client, "us-east-1").loginNames("acme/web", "qa")).toEqual(
      [],
    );
    // Stored before the login tag: the names tag, filtered.
    const older = sender({}, { Tags: [{ Key: "lgtmoose:keys", Value: "A VERIFY_LOGIN_EMAIL B" }] });
    expect(await awsVerifyEnvStore(older.client, "us-east-1").loginNames("acme/web", "qa")).toEqual(
      ["VERIFY_LOGIN_EMAIL"],
    );
    // Missing, or scheduled for deletion: none.
    const missing = sender({ DescribeSecretCommand: named("ResourceNotFoundException") });
    expect(
      await awsVerifyEnvStore(missing.client, "us-east-1").loginNames("acme/web", "qa"),
    ).toEqual([]);
    const scheduled = sender(
      {},
      {
        Tags: [{ Key: "lgtmoose:login-keys", Value: "VERIFY_LOGIN_EMAIL" }],
        DeletedDate: new Date("2026-12-10T00:00:00Z"),
      },
    );
    expect(
      await awsVerifyEnvStore(scheduled.client, "us-east-1").loginNames("acme/web", "qa"),
    ).toEqual([]);
    const denied = sender({ DescribeSecretCommand: named("AccessDeniedException", "no") });
    await expect(
      awsVerifyEnvStore(denied.client, "us-east-1").loginNames("acme/web", "qa"),
    ).rejects.toThrow(/describing lgtmoose\/verify\/acme\/web\/qa/);
  });

  it("replaces an existing one, and restores one scheduled for deletion first", async () => {
    const exists = sender({ CreateSecretCommand: named("ResourceExistsException") });
    expect(
      await awsVerifyEnvStore(exists.client, "us-east-1")[putEnvironment]("acme/web", "qa", {
        A: "1",
      }),
    ).toEqual({ outcome: "updated" });
    expect(exists.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
    const scheduled = sender({
      CreateSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
    });
    expect(
      await awsVerifyEnvStore(scheduled.client, "us-east-1")[putEnvironment]("acme/web", "qa", {
        A: "1",
      }),
    ).toEqual({ outcome: "restored" });
    expect(scheduled.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      RestoreSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
  });

  it("lists from tags without reading a value, and only this repository's", async () => {
    const { client, sent } = sender();
    expect(await awsVerifyEnvStore(client, "us-east-1").list("acme/web")).toEqual([
      {
        environment: "staging",
        keys: ["A", "B"],
        keyCount: 3,
        lastChanged: new Date("2026-12-01T00:00:00Z"),
      },
    ]);
    expect(sent.map((s) => s.name)).toEqual([ListSecretsCommand.name]);
  });

  it("schedules a restored secret's deletion again when AWS refuses its new values", async () => {
    const scheduled = () => named("InvalidRequestException", "It's scheduled for deletion.");
    // Refused outright: the restore is undone.
    const refused = sender({
      CreateSecretCommand: scheduled(),
      PutSecretValueCommand: named("AccessDeniedException", "not allowed"),
    });
    await expect(
      awsVerifyEnvStore(refused.client, "us-east-1")[putEnvironment]("acme/web", "qa", {
        A: SECRETS[0] ?? "",
      }),
    ).rejects.toThrow(
      /failed on storing lgtmoose\/verify\/acme\/web\/qa: .*It was restored first, so it's been scheduled for deletion again, on 2026-12-15 10:00 UTC: its OLD values aren't used\./,
    );
    expect(refused.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      RestoreSecretCommand.name,
      PutSecretValueCommand.name,
      DeleteSecretCommand.name,
    ]);
    expect(refused.sent.at(-1)?.input).toMatchObject({ RecoveryWindowInDays: 7 });
    // The deletion fails too: says the OLD values are live.
    const both = sender({
      CreateSecretCommand: scheduled(),
      PutSecretValueCommand: named("AccessDeniedException", "not allowed"),
      DeleteSecretCommand: named("AccessDeniedException", "not allowed either"),
    });
    await expect(
      awsVerifyEnvStore(both.client, "us-east-1")[putEnvironment]("acme/web", "qa", { A: "1" }),
    ).rejects.toThrow(/scheduling its deletion again failed too .*it holds its OLD values/);
    // Maybe applied (a server error): never deleted, since the new values may be there.
    const unsure = sender({
      CreateSecretCommand: scheduled(),
      PutSecretValueCommand: named("InternalServiceError", "try later"),
    });
    await expect(
      awsVerifyEnvStore(unsure.client, "us-east-1")[putEnvironment]("acme/web", "qa", { A: "1" }),
    ).rejects.toThrow(/may hold its OLD values or the new ones/);
    expect(unsure.sent.map((s) => s.name)).not.toContain(DeleteSecretCommand.name);
  });

  it("schedules a removal, and says when there's nothing to remove", async () => {
    const { client } = sender();
    expect(await awsVerifyEnvStore(client, "us-east-1").remove("acme/web", "qa", 7)).toEqual({
      status: "scheduled",
      deletionDate: new Date("2026-12-15T10:00:00Z"),
    });
    const missing = sender({ DeleteSecretCommand: named("ResourceNotFoundException") });
    expect(
      await awsVerifyEnvStore(missing.client, "us-east-1").remove("acme/web", "qa", 7),
    ).toEqual({ status: "missing" });
    const scheduled = sender({
      DeleteSecretCommand: named("InvalidRequestException", "It's scheduled for deletion."),
    });
    expect(
      await awsVerifyEnvStore(scheduled.client, "us-east-1").remove("acme/web", "qa", 7),
    ).toEqual({ status: "already-scheduled" });
  });

  it("adds the CLI's sign-in hint to a credentials error, or the caller's instead", async () => {
    const expired = () => named("ExpiredTokenException", "The security token has expired.");
    const cli = sender({ ListSecretsCommand: expired() });
    await expect(awsVerifyEnvStore(cli.client, "us-east-1").list("acme/web")).rejects.toThrow(
      "AWS Secrets Manager (us-east-1) failed on listing lgtmoose/verify/acme/web/*: The security token has expired. Sign in to AWS first (for example `aws sso login`), then try again.",
    );
    const own = sender({ CreateSecretCommand: expired() });
    await expect(
      awsVerifyEnvStore(own.client, "us-east-1", {
        credentialsHint: "Ask whoever runs this deployment.",
      })[putEnvironment]("acme/web", "qa", { A: "1" }),
    ).rejects.toThrow(
      new Error(
        "AWS Secrets Manager (us-east-1) failed on creating lgtmoose/verify/acme/web/qa: The security token has expired. Ask whoever runs this deployment.",
      ),
    );
    const none = sender({ DeleteSecretCommand: expired() });
    await expect(
      awsVerifyEnvStore(none.client, "us-east-1", { credentialsHint: "" }).remove(
        "acme/web",
        "qa",
        7,
      ),
    ).rejects.toThrow(/: The security token has expired\.$/);
  });

  it("sends only the commands the dashboard's role is granted, tagging every write with its kind", async () => {
    // What infra/cdk/lib/dashboard-stack.ts grants on `lgtmoose/verify/*` (NIC-1875): a command
    // added here needs a grant there. CreateSecret and TagResource are granted only when the
    // request's kind tag is `verify-environment`; GetSecretValue is denied.
    const scheduled = () => named("InvalidRequestException", "It's scheduled for deletion.");
    const runs = [
      sender(),
      sender({ CreateSecretCommand: named("ResourceExistsException") }),
      sender({ CreateSecretCommand: scheduled() }),
      sender({
        CreateSecretCommand: scheduled(),
        PutSecretValueCommand: named("AccessDeniedException", "not allowed"),
      }),
    ];
    for (const { client } of runs) {
      const store = awsVerifyEnvStore(client, "us-east-1");
      await store[putEnvironment]("acme/web", "qa", { A: "1" }).catch(() => undefined);
      await store.list("acme/web");
      await store.state("acme/web", "qa");
      await store.remove("acme/web", "qa", 7);
    }
    // The planner's sign-in names (NIC-1874): a describe, and nothing else.
    const login = sender();
    await awsVerifyEnvStore(login.client, "us-east-1").loginNames("acme/web", "qa");
    expect(login.sent.map((s) => s.name)).toEqual([DescribeSecretCommand.name]);
    runs.push(login);
    const sent = runs.flatMap((run) => run.sent);
    expect([...new Set(sent.map((s) => s.name))].sort()).toEqual([
      CreateSecretCommand.name,
      DeleteSecretCommand.name,
      DescribeSecretCommand.name,
      ListSecretsCommand.name,
      PutSecretValueCommand.name,
      RestoreSecretCommand.name,
      TagResourceCommand.name,
    ]);
    const tagged = sent.filter(
      (s) => s.name === CreateSecretCommand.name || s.name === TagResourceCommand.name,
    );
    expect(tagged.length).toBeGreaterThan(0);
    for (const { input } of tagged) {
      expect(input.Tags).toContainEqual({ Key: "lgtmoose:kind", Value: "verify-environment" });
      // The sign-in names' tag goes in the same request, under the same kind tag.
      expect(input.Tags).toContainEqual(expect.objectContaining({ Key: "lgtmoose:login-keys" }));
    }
    // Never forced, never with less than 7 days: the role denies both.
    for (const { input } of sent.filter((s) => s.name === DeleteSecretCommand.name)) {
      expect(input.ForceDeleteWithoutRecovery).toBeUndefined();
      expect(input.RecoveryWindowInDays).toBe(7);
    }
  });

  it("keeps as many whole names as fit in a tag", () => {
    const keys = Array.from({ length: 40 }, (_, i) => `VARIABLE_${i}`);
    const tag = keysTag(keys);
    expect(tag.length).toBeLessThanOrEqual(256);
    expect(tag.split(" ").every((key) => keys.includes(key))).toBe(true);
  });
});

describe("the docker compose store", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lgtmoose-verify-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes a private file per environment, lists names only, and deletes at once", async () => {
    const secrets = join(dir, "verify");
    const store = secretsDirVerifyEnvStore(secrets);
    expect(await store[putEnvironment]("Acme/Web", "staging", { A: SECRETS[0] ?? "" })).toEqual({
      outcome: "created",
    });
    expect(await store[putEnvironment]("acme/web", "staging", { A: "2", B: "3" })).toEqual({
      outcome: "updated",
    });
    const file = join(secrets, "lgtmoose__verify__acme__web__staging");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ A: "2", B: "3" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(secrets)).mode & 0o777).toBe(0o700);
    // Another repository whose name starts the same way isn't listed.
    await writeFile(join(secrets, "lgtmoose__verify__acme__web__x__qa"), "{}");
    expect(await store.list("acme/web")).toEqual([
      { environment: "staging", keys: ["A", "B"], keyCount: 2, lastChanged: expect.any(Date) },
    ]);
    // A stored environment with a prototype's names reads back with them.
    await store[putEnvironment](
      "acme/web",
      "odd",
      JSON.parse('{"__proto__":"1","constructor":"2"}'),
    );
    expect((await store.list("acme/web")).find((env) => env.environment === "odd")?.keys).toEqual([
      "__proto__",
      "constructor",
    ]);
    await store.remove("acme/web", "odd", 7);
    // Login names from the parsed file, values dropped; none for an environment not stored.
    await store[putEnvironment]("acme/web", "qa", { A: "1", VERIFY_LOGIN_EMAIL: SECRETS[0] ?? "" });
    expect(await store.loginNames("Acme/Web", "qa")).toEqual(["VERIFY_LOGIN_EMAIL"]);
    expect(await store.loginNames("acme/web", "prod")).toEqual([]);
    await store.remove("acme/web", "qa", 7);
    expect(await store.remove("acme/web", "staging", 7)).toEqual({ status: "removed" });
    expect(await store.remove("acme/web", "staging", 7)).toEqual({ status: "missing" });
    expect(await secretsDirVerifyEnvStore(join(dir, "none")).list("acme/web")).toEqual([]);
  });

  it("holds a secrets directory that was already there to mode 0700", async () => {
    const secrets = join(dir, "verify");
    await mkdir(secrets, { mode: 0o755 });
    await chmod(secrets, 0o755);
    await secretsDirVerifyEnvStore(secrets)[putEnvironment]("acme/web", "staging", { A: "1" });
    expect((await stat(secrets)).mode & 0o777).toBe(0o700);
  });
});
