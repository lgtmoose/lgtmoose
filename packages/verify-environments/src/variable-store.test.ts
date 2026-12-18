import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  ListSecretsCommand,
  PutSecretValueCommand,
  RestoreSecretCommand,
  TagResourceCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  DeleteParameterCommand,
  GetParametersByPathCommand,
  PutParameterCommand,
} from "@aws-sdk/client-ssm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { putEnvironment, secretsDirVerifyEnvStore, type VerifySecretsSender } from "./env-store.js";
import {
  awsVerifySecretStore,
  awsVerifySettingStore,
  putVariable,
  secretsDirVerifySecretStore,
  settingsDirVerifySettingStore,
  type VerifySettingsSender,
} from "./variable-store.js";

/** A value: no tag, description, name or error may contain it. */
const SECRET = "hunter2-db-password";
const named = (name: string, message = name) => Object.assign(new Error(message), { name });

describe("the AWS settings store", () => {
  function sender(
    replies: Partial<Record<string, object[]>> = {},
    failures: Record<string, Error> = {},
  ) {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const client: VerifySettingsSender = {
      async send(command) {
        const name = command.constructor.name;
        sent.push({ name, input: command.input as unknown as Record<string, unknown> });
        const failure = failures[name];
        if (failure !== undefined) throw failure;
        return replies[name]?.shift() ?? {};
      },
    };
    return { client, sent };
  }

  it("puts one String parameter under the environment's lowercased path", async () => {
    const { client, sent } = sender({
      [PutParameterCommand.name]: [{ Version: 1 }, { Version: 4 }],
    });
    const store = awsVerifySettingStore(client, "eu-west-1");
    expect(await store[putVariable]("Acme/Web", "qa", "API_URL", "https://qa.example.com")).toEqual(
      {
        outcome: "created",
      },
    );
    expect(
      await store[putVariable]("acme/web", "qa", "API_URL", "https://qa2.example.com"),
    ).toEqual({
      outcome: "updated",
    });
    expect(sent[0]).toEqual({
      name: PutParameterCommand.name,
      input: expect.objectContaining({
        Name: "/lgtmoose/verify/acme/web/qa/API_URL",
        Value: "https://qa.example.com",
        Type: "String",
        Overwrite: true,
      }),
    });
    expect(store.where("acme/web", "qa", "API_URL")).toBe(
      "/lgtmoose/verify/acme/web/qa/API_URL (eu-west-1)",
    );
  });

  it("refuses a name that isn't a variable's before sending anything", async () => {
    const { client, sent } = sender();
    const store = awsVerifySettingStore(client, "us-east-1");
    await expect(store[putVariable]("acme/web", "qa", "../X", "v")).rejects.toThrow();
    await expect(store[putVariable]("acme/web", "qa/x", "X", "v")).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("lists one environment's settings with their values, every page, String parameters only", async () => {
    const { client, sent } = sender({
      [GetParametersByPathCommand.name]: [
        {
          Parameters: [
            { Name: "/lgtmoose/verify/acme/web/qa/B", Type: "String", Value: "2" },
            { Name: "/lgtmoose/verify/acme/web/qa/S", Type: "SecureString", Value: "AQI..." },
          ],
          NextToken: "next",
        },
        {
          Parameters: [
            {
              Name: "/lgtmoose/verify/acme/web/qa/A",
              Type: "String",
              Value: "1",
              LastModifiedDate: new Date("2026-12-01T00:00:00Z"),
            },
          ],
        },
      ],
    });
    expect(await awsVerifySettingStore(client, "us-east-1").list("Acme/Web", "qa")).toEqual([
      {
        environment: "qa",
        name: "A",
        value: "1",
        lastChanged: new Date("2026-12-01T00:00:00Z"),
      },
      { environment: "qa", name: "B", value: "2", lastChanged: undefined },
    ]);
    expect(sent.map((s) => s.input)).toEqual([
      { Path: "/lgtmoose/verify/acme/web/qa", Recursive: false },
      { Path: "/lgtmoose/verify/acme/web/qa", Recursive: false, NextToken: "next" },
    ]);
  });

  it("lists a repository's settings across environments, recursively, skipping deeper names", async () => {
    const { client, sent } = sender({
      [GetParametersByPathCommand.name]: [
        {
          Parameters: [
            { Name: "/lgtmoose/verify/acme/web/qa/A", Type: "String", Value: "1" },
            { Name: "/lgtmoose/verify/acme/web/staging/A", Type: "String", Value: "2" },
            { Name: "/lgtmoose/verify/acme/web/qa/deeper/A", Type: "String", Value: "3" },
            { Name: "/lgtmoose/verify/acme/web/Bad_Env/A", Type: "String", Value: "4" },
          ],
        },
      ],
    });
    const listed = await awsVerifySettingStore(client, "us-east-1").list("acme/web");
    expect(listed.map((s) => [s.environment, s.name, s.value])).toEqual([
      ["qa", "A", "1"],
      ["staging", "A", "2"],
    ]);
    expect(sent[0]?.input).toEqual({ Path: "/lgtmoose/verify/acme/web", Recursive: true });
  });

  it("removes one at once, says when it wasn't there, and wraps other errors", async () => {
    const ok = sender();
    expect(
      await awsVerifySettingStore(ok.client, "us-east-1").remove("acme/web", "qa", "A"),
    ).toEqual({ status: "removed" });
    expect(ok.sent).toEqual([
      { name: DeleteParameterCommand.name, input: { Name: "/lgtmoose/verify/acme/web/qa/A" } },
    ]);
    const gone = sender({}, { [DeleteParameterCommand.name]: named("ParameterNotFound") });
    expect(
      await awsVerifySettingStore(gone.client, "us-east-1").remove("acme/web", "qa", "A"),
    ).toEqual({ status: "missing" });
    const denied = sender({}, { [DeleteParameterCommand.name]: named("AccessDeniedException") });
    await expect(
      awsVerifySettingStore(denied.client, "us-east-1").remove("acme/web", "qa", "A"),
    ).rejects.toThrow(
      "AWS Systems Manager Parameter Store (us-east-1) failed on deleting /lgtmoose/verify/acme/web/qa/A: AccessDeniedException.",
    );
  });
});

describe("the AWS secret variable store", () => {
  function sender(failures: Record<string, Error> = {}, listed: Record<string, unknown>[] = []) {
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
        if (command instanceof ListSecretsCommand) return { SecretList: listed };
        if (command instanceof DeleteSecretCommand) {
          return { DeletionDate: new Date("2026-12-24T10:00:00Z") };
        }
        return {};
      },
    };
    return { client, sent };
  }

  const tags = (environment: string, variable: string) => [
    { Key: "lgtmoose:kind", Value: "verify-environment" },
    { Key: "lgtmoose:variable", Value: variable },
    { Key: "lgtmoose:environment", Value: environment },
  ];

  it("creates one secret under its environment's name, tagged as a variable, never with its value", async () => {
    const { client, sent } = sender();
    const store = awsVerifySecretStore(client, "eu-west-1");
    expect(await store[putVariable]("Acme/Web", "qa", "DB_PASSWORD", SECRET)).toEqual({
      outcome: "created",
    });
    expect(sent.map((s) => s.name)).toEqual([CreateSecretCommand.name]);
    const input = sent[0]?.input ?? {};
    expect(input.Name).toBe("lgtmoose/verify/acme/web/qa/DB_PASSWORD");
    expect(input.SecretString).toBe(SECRET);
    expect(input.Tags).toEqual([
      { Key: "app", Value: "lgtmoose" },
      { Key: "lgtmoose:kind", Value: "verify-environment" },
      { Key: "lgtmoose:repo", Value: "acme/web" },
      { Key: "lgtmoose:environment", Value: "qa" },
      { Key: "lgtmoose:variable", Value: "DB_PASSWORD" },
    ]);
    expect(JSON.stringify(input.Tags)).not.toContain(SECRET);
    expect(String(input.Description)).not.toContain(SECRET);
    expect(store.where("acme/web", "qa", "DB_PASSWORD")).toBe(
      "lgtmoose/verify/acme/web/qa/DB_PASSWORD (eu-west-1)",
    );
  });

  it("replaces one that exists, and restores one scheduled for deletion first", async () => {
    const exists = sender({ CreateSecretCommand: named("ResourceExistsException") });
    expect(
      await awsVerifySecretStore(exists.client, "us-east-1")[putVariable](
        "acme/web",
        "qa",
        "A",
        SECRET,
      ),
    ).toEqual({ outcome: "updated" });
    expect(exists.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
    const scheduled = sender({
      CreateSecretCommand: named(
        "InvalidRequestException",
        "You can't create this secret because a secret with this name is already scheduled for deletion.",
      ),
    });
    expect(
      await awsVerifySecretStore(scheduled.client, "us-east-1")[putVariable](
        "acme/web",
        "qa",
        "A",
        SECRET,
      ),
    ).toEqual({ outcome: "restored" });
    expect(scheduled.sent.map((s) => s.name)).toEqual([
      CreateSecretCommand.name,
      RestoreSecretCommand.name,
      PutSecretValueCommand.name,
      TagResourceCommand.name,
    ]);
  });

  it("schedules the deletion again when a restored secret's new value is refused", async () => {
    const { client, sent } = sender({
      CreateSecretCommand: named("InvalidRequestException", "it is scheduled for deletion"),
      PutSecretValueCommand: named("ValidationException"),
    });
    await expect(
      awsVerifySecretStore(client, "us-east-1")[putVariable]("acme/web", "qa", "A", SECRET),
    ).rejects.toThrow(/scheduled for deletion again/);
    expect(sent.at(-1)).toEqual({
      name: DeleteSecretCommand.name,
      input: { SecretId: "lgtmoose/verify/acme/web/qa/A", RecoveryWindowInDays: 7 },
    });
  });

  it("lists names from names and tags only: never an environment, another case, or a secret it didn't write", async () => {
    const { client, sent } = sender({}, [
      { Name: "lgtmoose/verify/acme/web/qa/B", Tags: tags("qa", "B") },
      {
        Name: "lgtmoose/verify/acme/web/qa/A",
        Tags: tags("qa", "A"),
        LastChangedDate: new Date("2026-12-01T00:00:00Z"),
      },
      { Name: "lgtmoose/verify/acme/web/staging/A", Tags: tags("staging", "A") },
      // An environment's own secret, another case, a name inside another, a deeper name, one
      // whose tag names another variable, and one without the kind.
      { Name: "lgtmoose/verify/acme/web/qa", Tags: tags("qa", "qa") },
      { Name: "LGTMOOSE/verify/acme/web/qa/C", Tags: tags("qa", "C") },
      { Name: "backup/lgtmoose/verify/acme/web/qa/C", Tags: tags("qa", "C") },
      { Name: "lgtmoose/verify/acme/web/qa/x/C", Tags: tags("qa", "C") },
      { Name: "lgtmoose/verify/acme/web/qa/D", Tags: tags("qa", "E") },
      { Name: "lgtmoose/verify/acme/web/qa/F", Tags: [{ Key: "lgtmoose:variable", Value: "F" }] },
    ]);
    const store = awsVerifySecretStore(client, "us-east-1");
    expect(await store.list("Acme/Web", "qa")).toEqual([
      { environment: "qa", name: "A", lastChanged: new Date("2026-12-01T00:00:00Z") },
      { environment: "qa", name: "B", lastChanged: undefined },
    ]);
    expect(sent[0]).toEqual({
      name: ListSecretsCommand.name,
      input: {
        Filters: [
          { Key: "name", Values: ["lgtmoose/verify/acme/web/qa/"] },
          { Key: "tag-key", Values: ["lgtmoose:variable"] },
        ],
      },
    });
    expect((await store.list("acme/web")).map((s) => `${s.environment}/${s.name}`)).toEqual([
      "qa/A",
      "qa/B",
      "staging/A",
    ]);
  });

  it("schedules a removal with the recovery window, and says when it was gone or already scheduled", async () => {
    const ok = sender();
    expect(
      await awsVerifySecretStore(ok.client, "us-east-1").remove("acme/web", "qa", "A", 7),
    ).toEqual({ status: "scheduled", deletionDate: new Date("2026-12-24T10:00:00Z") });
    expect(ok.sent[0]?.input).toEqual({
      SecretId: "lgtmoose/verify/acme/web/qa/A",
      RecoveryWindowInDays: 7,
    });
    const gone = sender({ DeleteSecretCommand: named("ResourceNotFoundException") });
    expect(
      await awsVerifySecretStore(gone.client, "us-east-1").remove("acme/web", "qa", "A", 7),
    ).toEqual({ status: "missing" });
    const again = sender({
      DeleteSecretCommand: named("InvalidRequestException", "it is marked for deletion"),
    });
    expect(
      await awsVerifySecretStore(again.client, "us-east-1").remove("acme/web", "qa", "A", 7),
    ).toEqual({ status: "already-scheduled" });
  });

  it("sends only the commands the dashboard's role is granted, tagging every write with its kind", async () => {
    // What infra/cdk/lib/dashboard-stack.ts grants on `lgtmoose/verify/*` (NIC-1875, NIC-1910):
    // CreateSecret and TagResource only when the request's kind tag is `verify-environment`, so
    // the variable's own tag goes in the same request; GetSecretValue is denied.
    const runs = [
      sender(),
      sender({ CreateSecretCommand: named("ResourceExistsException") }),
      sender({ CreateSecretCommand: named("InvalidRequestException", "scheduled for deletion") }),
    ];
    for (const { client } of runs) {
      const store = awsVerifySecretStore(client, "us-east-1");
      await store[putVariable]("acme/web", "qa", "A", SECRET);
      await store.list("acme/web", "qa");
      await store.remove("acme/web", "qa", "A", 7);
    }
    const sent = runs.flatMap((run) => run.sent);
    expect([...new Set(sent.map((s) => s.name))].sort()).toEqual([
      CreateSecretCommand.name,
      DeleteSecretCommand.name,
      ListSecretsCommand.name,
      PutSecretValueCommand.name,
      RestoreSecretCommand.name,
      TagResourceCommand.name,
    ]);
    const tagged = sent.filter(
      (s) => s.name === CreateSecretCommand.name || s.name === TagResourceCommand.name,
    );
    expect(tagged.map((s) => s.name)).toContain(TagResourceCommand.name);
    for (const { input } of tagged) {
      expect(input.Tags).toContainEqual({ Key: "lgtmoose:kind", Value: "verify-environment" });
      expect(input.Tags).toContainEqual({ Key: "lgtmoose:variable", Value: "A" });
    }
  });
});

describe("the docker compose stores", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "verify-variables-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps one setting per file, lists them with values, and removes one at once", async () => {
    const store = settingsDirVerifySettingStore(join(dir, "settings"));
    expect(await store.list("acme/web")).toEqual([]);
    expect(await store[putVariable]("Acme/Web", "qa", "API_URL", "https://qa.example.com")).toEqual(
      {
        outcome: "created",
      },
    );
    expect(
      await store[putVariable]("acme/web", "qa", "API_URL", "https://qa2.example.com"),
    ).toEqual({
      outcome: "updated",
    });
    await store[putVariable]("acme/web", "staging", "FLAG", "on");
    const file = store.where("acme/web", "qa", "API_URL");
    expect(file).toBe(join(dir, "settings", "lgtmoose__verify__acme__web__qa", "API_URL"));
    expect(await readFile(file, "utf8")).toBe("https://qa2.example.com");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await store.list("acme/web")).map((s) => [s.environment, s.name, s.value])).toEqual([
      ["qa", "API_URL", "https://qa2.example.com"],
      ["staging", "FLAG", "on"],
    ]);
    expect((await store.list("acme/web", "staging")).map((s) => s.name)).toEqual(["FLAG"]);
    expect(await store.remove("acme/web", "qa", "API_URL")).toEqual({ status: "removed" });
    expect(await store.remove("acme/web", "qa", "API_URL")).toEqual({ status: "missing" });
    await expect(store[putVariable]("acme/web", "qa", "../escape", "v")).rejects.toThrow();
  });

  it("keeps one secret per file beside the environments, listed by name, never as an environment", async () => {
    const secrets = join(dir, "secrets", "verify");
    const store = secretsDirVerifySecretStore(secrets);
    const environments = secretsDirVerifyEnvStore(secrets);
    await environments[putEnvironment]("acme/web", "qa", { A: "1" });
    expect(await store[putVariable]("acme/web", "qa", "DB_PASSWORD", SECRET)).toEqual({
      outcome: "created",
    });
    await store[putVariable]("acme/web", "staging", "TOKEN", SECRET);
    expect(await store[putVariable]("acme/web", "qa", "DB_PASSWORD", SECRET)).toEqual({
      outcome: "updated",
    });
    const file = store.where("acme/web", "qa", "DB_PASSWORD");
    expect(file).toBe(join(secrets, "variables", "lgtmoose__verify__acme__web__qa", "DB_PASSWORD"));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(secrets, "variables"))).mode & 0o777).toBe(0o700);
    expect(
      (await store.list("acme/web")).map((s) => ({ environment: s.environment, name: s.name })),
    ).toEqual([
      { environment: "qa", name: "DB_PASSWORD" },
      { environment: "staging", name: "TOKEN" },
    ]);
    expect(JSON.stringify(await store.list("acme/web", "qa"))).not.toContain(SECRET);
    // The environments' store still sees only the environment's own file.
    expect((await environments.list("acme/web")).map((e) => e.environment)).toEqual(["qa"]);
    expect(await environments.leftovers?.("acme/web")).toEqual([]);
    expect(await store.remove("acme/web", "qa", "DB_PASSWORD", 7)).toEqual({ status: "removed" });
    expect(await store.remove("acme/web", "qa", "DB_PASSWORD", 7)).toEqual({ status: "missing" });
  });

  it("ignores files that aren't a variable's, and another repository's environments", async () => {
    const store = secretsDirVerifySecretStore(dir);
    const env = join(dir, "variables", "lgtmoose__verify__acme__web__qa");
    await mkdir(env, { recursive: true });
    await writeFile(join(env, ".A.0f0f.tmp"), "x");
    await writeFile(join(env, "not-a-name"), "x");
    // Repository `acme/web__qa`'s environment `staging`.
    await mkdir(join(dir, "variables", "lgtmoose__verify__acme__web__qa__staging"));
    await writeFile(join(dir, "variables", "lgtmoose__verify__acme__web__qa__staging", "B"), "x");
    expect(await store.list("acme/web")).toEqual([]);
    expect(await readdir(env)).toHaveLength(2);
  });

  it("names the temporary files an interrupted put left, for the repository only, never reading them", async () => {
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    for (const store of [
      secretsDirVerifySecretStore(join(dir, "secrets")),
      settingsDirVerifySettingStore(join(dir, "settings")),
    ]) {
      expect(await store.leftovers?.("acme/web")).toEqual([]);
      await store[putVariable]("acme/web", "qa", "A", "1");
      const env = dirname(store.where("acme/web", "qa", "A"));
      await writeFile(join(env, `.TOKEN.${uuid}.tmp`), SECRET);
      await writeFile(join(env, `.not-a-name.${uuid}.tmp`), "x");
      await writeFile(join(env, ".A.short.tmp"), "x");
      // Repository `acme/web__qa`'s environment `staging`: not acme/web's.
      const other = dirname(store.where("acme/web__qa", "staging", "A"));
      await mkdir(other, { recursive: true });
      await writeFile(join(other, `.B.${uuid}.tmp`), "x");
      expect(await store.leftovers?.("acme/web")).toEqual([join(env, `.TOKEN.${uuid}.tmp`)]);
      expect((await store.list("acme/web")).map((s) => s.name)).toEqual(["A"]);
    }
  });
});
