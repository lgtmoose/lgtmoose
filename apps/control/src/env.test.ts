import { chainConfigEnv, parseDeployConfig } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_BATCH_TIMEOUT_MS,
  readCommand,
  readCommandAliases,
  readCommandHint,
  readControlEnv,
  readDispatchEnv,
  readReconcileEnv,
  readMaxExplanations,
  readReviewSettings,
  readTicketSettings,
} from "./env.js";

describe("readTicketSettings", () => {
  it("is off when unset or none", () => {
    expect(readTicketSettings({})).toEqual({ provider: "none" });
    expect(readTicketSettings({ LGTMOOSE_TICKETS: "none" })).toEqual({ provider: "none" });
  });

  it("reads Linear's secret, limit and teams", () => {
    expect(
      readTicketSettings({
        LGTMOOSE_TICKETS: "linear",
        LGTMOOSE_TICKETS_SECRET_ID: "lgtmoose/tickets/linear",
        LGTMOOSE_TICKETS_MAX: "5",
        LGTMOOSE_TICKETS_TEAMS: "eng, web,",
        LGTMOOSE_TICKETS_PUBLIC_DETAILS: "true",
      }),
    ).toEqual({
      provider: "linear",
      secretArn: "lgtmoose/tickets/linear",
      maxPerPullRequest: 5,
      teamKeys: ["ENG", "WEB"],
      detailsOnPublicRepos: true,
    });
    expect(
      readTicketSettings({
        LGTMOOSE_TICKETS: "linear",
        LGTMOOSE_TICKETS_SECRET_ID: "s",
      }),
    ).toMatchObject({ maxPerPullRequest: 3, teamKeys: [], detailsOnPublicRepos: false });
  });

  it("refuses an unknown provider, a missing secret and a bad limit", () => {
    expect(() => readTicketSettings({ LGTMOOSE_TICKETS: "jira" })).toThrow("unknown provider");
    expect(() => readTicketSettings({ LGTMOOSE_TICKETS: "linear" })).toThrow("SECRET_ID");
    expect(() =>
      readTicketSettings({
        LGTMOOSE_TICKETS: "linear",
        LGTMOOSE_TICKETS_SECRET_ID: "s",
        LGTMOOSE_TICKETS_MAX: "11",
      }),
    ).toThrow("0 to 10");
  });
});

describe("readReviewSettings", () => {
  it("defaults to shadow mode and the default timeout", () => {
    expect(readReviewSettings({})).toEqual({
      model: "",
      batchTimeoutMs: DEFAULT_BATCH_TIMEOUT_MS,
      shadow: true,
      maxReplyJudgements: 10,
      maxExplanations: 5,
    });
  });

  it("reads the personal providers only when the stack set them (NIC-1230)", () => {
    const config = parseDeployConfig({
      region: "eu-west-2",
      allowedOrgs: ["acme"],
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
      personalCredentials: { claude: true },
    });
    const chain = readReviewSettings({ LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(config) }).chain;
    expect(chain?.personalCredentials.claude).toBe(true);
    expect(readReviewSettings({ LGTMOOSE_PERSONAL_PROVIDERS: "" }).chain).toBeUndefined();
  });

  it("reads the most explains answered by a model per run", () => {
    expect(readReviewSettings({ LGTMOOSE_MAX_EXPLANATIONS: "0" }).maxExplanations).toBe(0);
    expect(readMaxExplanations({ LGTMOOSE_MAX_EXPLANATIONS: "3" })).toBe(3);
    expect(readMaxExplanations({})).toBe(5);
    expect(() => readMaxExplanations({ LGTMOOSE_MAX_EXPLANATIONS: "-1" })).toThrow();
    expect(() => readMaxExplanations({ LGTMOOSE_MAX_EXPLANATIONS: "x" })).toThrow();
  });

  it("reads the command aliases (NIC-1119)", () => {
    expect(readCommandAliases({})).toEqual([]);
    expect(readCommandAliases({ LGTMOOSE_COMMAND_ALIASES: "" })).toEqual([]);
    expect(readCommandAliases({ LGTMOOSE_COMMAND_ALIASES: " lgtmoose, review-bot ," })).toEqual([
      "lgtmoose",
      "review-bot",
    ]);
    for (const bad of ["@lgtmoose", "a b", "-x", "x--y", "a,b,c,d,e,f"]) {
      expect(() => readCommandAliases({ LGTMOOSE_COMMAND_ALIASES: bad })).toThrow();
    }
  });

  it("reads whether the wrong-handle hint is on (NIC-1119)", () => {
    expect(readCommandHint({})).toBe(true);
    expect(readCommandHint({ LGTMOOSE_COMMAND_HINT: " " })).toBe(true);
    expect(readCommandHint({ LGTMOOSE_COMMAND_HINT: "TRUE" })).toBe(true);
    expect(readCommandHint({ LGTMOOSE_COMMAND_HINT: "False" })).toBe(false);
    for (const bad of ["0", "no", "off", "yes"]) {
      expect(() => readCommandHint({ LGTMOOSE_COMMAND_HINT: bad })).toThrow("true or false");
    }
  });

  it("reads the most replies to judge per run", () => {
    expect(readReviewSettings({ LGTMOOSE_MAX_REPLY_JUDGEMENTS: "0" }).maxReplyJudgements).toBe(0);
    expect(() => readReviewSettings({ LGTMOOSE_MAX_REPLY_JUDGEMENTS: "-1" })).toThrow();
    expect(() => readReviewSettings({ LGTMOOSE_MAX_REPLY_JUDGEMENTS: "x" })).toThrow();
  });

  it("posts only on an explicit false", () => {
    expect(readReviewSettings({ LGTMOOSE_SHADOW: "false" }).shadow).toBe(false);
    expect(readReviewSettings({ LGTMOOSE_SHADOW: "no" }).shadow).toBe(true);
  });

  it("rejects a timeout that isn't a positive whole number", () => {
    for (const value of ["0", "-1", "1.5", "soon"]) {
      expect(() => readReviewSettings({ LGTMOOSE_BATCH_TIMEOUT_MS: value })).toThrow();
    }
  });
});

describe("readCommand", () => {
  const base = { LGTMOOSE_EXECUTION_ARN: "arn:exec" };

  it("reads each command's inputs", () => {
    expect(
      readCommand({
        ...base,
        LGTMOOSE_COMMAND: "prepare",
        LGTMOOSE_JOB: "{}",
        LGTMOOSE_TASK_TOKEN: "t",
      }),
    ).toEqual({ command: "prepare", executionArn: "arn:exec", job: "{}", taskToken: "t" });
    expect(
      readCommand({
        ...base,
        LGTMOOSE_COMMAND: "post",
        LGTMOOSE_RUN_ID: "r",
        LGTMOOSE_TASK_TOKEN: "t",
      }),
    ).toEqual({ command: "post", executionArn: "arn:exec", runId: "r", taskToken: "t" });
    // How many attempts the post step has.
    expect(
      readCommand({
        ...base,
        LGTMOOSE_COMMAND: "post",
        LGTMOOSE_RUN_ID: "r",
        LGTMOOSE_TASK_TOKEN: "t",
        LGTMOOSE_POST_ATTEMPTS: "4",
        LGTMOOSE_POST_RETRY: "2",
      }),
    ).toMatchObject({ attempts: 4, retry: 2 });
    expect(
      readCommand({
        ...base,
        LGTMOOSE_COMMAND: "post",
        LGTMOOSE_RUN_ID: "r",
        LGTMOOSE_TASK_TOKEN: "t",
        LGTMOOSE_POST_ATTEMPTS: "not a number",
      }),
    ).not.toHaveProperty("attempts");
    expect(readCommand({ ...base, LGTMOOSE_COMMAND: "fail" })).toEqual({
      command: "fail",
      executionArn: "arn:exec",
      error: "unknown error",
    });
  });

  it("names what's missing", () => {
    expect(() => readCommand({ ...base, LGTMOOSE_COMMAND: "post" })).toThrow("LGTMOOSE_RUN_ID");
    expect(() => readCommand({ ...base, LGTMOOSE_COMMAND: "post", LGTMOOSE_RUN_ID: "r" })).toThrow(
      "LGTMOOSE_TASK_TOKEN",
    );
    expect(() => readCommand({ LGTMOOSE_COMMAND: "post" })).toThrow("LGTMOOSE_EXECUTION_ARN");
    expect(() => readCommand({ ...base, LGTMOOSE_COMMAND: "deploy" })).toThrow("Unknown");
  });
});

describe("readControlEnv", () => {
  it("reads every setting", () => {
    expect(
      readControlEnv({
        ARTIFACT_BUCKET: "bucket",
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        GITHUB_APP_SECRET_ARN: "arn:gh",
      }),
    ).toEqual({
      artifactBucket: "bucket",
      databaseSecretArn: "arn:db",
      databaseName: "lgtmoose",
      githubAppSecretArn: "arn:gh",
    });
    expect(
      readControlEnv({
        ARTIFACT_BUCKET: "bucket",
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        GITHUB_APP_SECRET_ARN: "arn:gh",
        LGTMOOSE_DATABASE_CA_FILE: " /etc/ssl/rds-global-bundle.pem ",
      }),
    ).toMatchObject({ databaseCaFile: "/etc/ssl/rds-global-bundle.pem" });
  });

  it("names the missing ones, counting blank as missing", () => {
    expect(readControlEnv({ ARTIFACT_BUCKET: " " })).toEqual({
      missing: ["ARTIFACT_BUCKET", "DATABASE_SECRET_ARN", "DATABASE_NAME", "GITHUB_APP_SECRET_ARN"],
    });
  });
});

describe("readDispatchEnv", () => {
  it("reads the dispatcher's variables, trimmed, or names the missing ones", () => {
    expect(
      readDispatchEnv({
        STATE_MACHINE_ARN: " arn:sm ",
        DEAD_LETTER_QUEUE_URL: "https://sqs/dlq",
        DATABASE_SECRET_ARN: "arn:secret",
        DATABASE_NAME: "lgtmoose",
      }),
    ).toEqual({
      stateMachineArn: "arn:sm",
      deadLetterQueueUrl: "https://sqs/dlq",
      databaseSecretArn: "arn:secret",
      databaseName: "lgtmoose",
    });
    expect(readDispatchEnv({ STATE_MACHINE_ARN: "arn:sm", DATABASE_NAME: " " })).toEqual({
      missing: ["DEAD_LETTER_QUEUE_URL", "DATABASE_SECRET_ARN", "DATABASE_NAME"],
    });
  });
});

describe("readReconcileEnv", () => {
  const env = {
    JOB_QUEUE_URL: "https://sqs/jobs.fifo",
    DATABASE_SECRET_ARN: "arn:db",
    DATABASE_NAME: "lgtmoose",
    GITHUB_APP_SECRET_ARN: "arn:app",
    ALLOWED_ORGS: " acme, beta ,",
  };

  it("reads the reconciler's variables and the artifact bucket", () => {
    expect(readReconcileEnv(env)).toEqual({
      jobQueueUrl: "https://sqs/jobs.fifo",
      databaseSecretArn: "arn:db",
      databaseName: "lgtmoose",
      githubAppSecretArn: "arn:app",
      allowedOrgs: ["acme", "beta"],
    });
    expect(readReconcileEnv({ ...env, ARTIFACT_BUCKET: "artifacts" })).toMatchObject({
      artifactBucket: "artifacts",
    });
  });

  it("reads the bots whose PRs are reviewed automatically (NIC-2117)", () => {
    expect(readReconcileEnv({ ...env, AUTO_REVIEW_BOTS: "a[bot],b[bot]" })).toMatchObject({
      autoReviewBots: ["a[bot]", "b[bot]"],
    });
    expect(readReconcileEnv({ ...env, AUTO_REVIEW_BOTS: "" })).not.toHaveProperty("autoReviewBots");
  });

  it("names missing variables, and an allowed-orgs list with no org in it", () => {
    expect(readReconcileEnv({ ...env, JOB_QUEUE_URL: "" })).toEqual({
      missing: ["JOB_QUEUE_URL"],
    });
    expect(readReconcileEnv({ ...env, ALLOWED_ORGS: " , " })).toEqual({
      missing: ["ALLOWED_ORGS"],
    });
  });

  it("allows empty or omitted ALLOWED_ORGS when MULTI_TENANT is true", async () => {
    const { readConversationEnv, readLearningsSyncEnv } = await import("./env.js");
    expect(
      readReconcileEnv({
        JOB_QUEUE_URL: "https://sqs/jobs.fifo",
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        GITHUB_APP_SECRET_ARN: "arn:app",
        ALLOWED_ORGS: "",
        MULTI_TENANT: "true",
      }),
    ).toEqual({
      jobQueueUrl: "https://sqs/jobs.fifo",
      databaseSecretArn: "arn:db",
      databaseName: "lgtmoose",
      githubAppSecretArn: "arn:app",
      allowedOrgs: [],
      multiTenant: true,
    });
    expect(
      readLearningsSyncEnv({
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        GITHUB_APP_SECRET_ARN: "arn:app",
        MULTI_TENANT: "true",
      }),
    ).toEqual({
      databaseSecretArn: "arn:db",
      databaseName: "lgtmoose",
      githubAppSecretArn: "arn:app",
      allowedOrgs: [],
      multiTenant: true,
    });
    expect(
      readControlEnv({
        ARTIFACT_BUCKET: "bucket",
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        GITHUB_APP_SECRET_ARN: "arn:app",
        MULTI_TENANT: "true",
      }),
    ).toMatchObject({ multiTenant: true });
    expect(
      readDispatchEnv({
        STATE_MACHINE_ARN: "arn:sm",
        DEAD_LETTER_QUEUE_URL: "https://sqs/dlq",
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        MULTI_TENANT: "true",
      }),
    ).toMatchObject({ multiTenant: true });
    expect(
      readConversationEnv({
        JOB_QUEUE_URL: "https://sqs/jobs.fifo",
        DATABASE_SECRET_ARN: "arn:db",
        DATABASE_NAME: "lgtmoose",
        GITHUB_APP_SECRET_ARN: "arn:app",
        MULTI_TENANT: "true",
      }),
    ).toMatchObject({ multiTenant: true });
  });

  it("treats CLOUD_INSTALLATIONS=true and LGTMOOSE_PROFILE=cloud consistently with MULTI_TENANT=true and rejects personal chains (NIC-1551)", async () => {
    const { chainConfigEnv, parseDeployConfig } = await import("@lgtmoose/config");
    const {
      readControlEnv,
      readConversationEnv,
      readDispatchEnv,
      readLearningsSyncEnv,
      readReconcileEnv,
      readReviewSettings,
    } = await import("./env.js");

    for (const cloudSignal of [
      { CLOUD_INSTALLATIONS: "true" },
      { LGTMOOSE_PROFILE: "cloud" },
    ] as const) {
      expect(
        readControlEnv({
          ARTIFACT_BUCKET: "bucket",
          DATABASE_SECRET_ARN: "arn:db",
          DATABASE_NAME: "lgtmoose",
          GITHUB_APP_SECRET_ARN: "arn:app",
          ...cloudSignal,
        }),
      ).toMatchObject({ multiTenant: true });
      expect(
        readDispatchEnv({
          STATE_MACHINE_ARN: "arn:sm",
          DEAD_LETTER_QUEUE_URL: "https://sqs/dlq",
          DATABASE_SECRET_ARN: "arn:db",
          DATABASE_NAME: "lgtmoose",
          ...cloudSignal,
        }),
      ).toMatchObject({ multiTenant: true });
      expect(
        readConversationEnv({
          JOB_QUEUE_URL: "https://sqs/jobs.fifo",
          DATABASE_SECRET_ARN: "arn:db",
          DATABASE_NAME: "lgtmoose",
          GITHUB_APP_SECRET_ARN: "arn:app",
          ...cloudSignal,
        }),
      ).toMatchObject({ multiTenant: true });
      expect(
        readReconcileEnv({
          JOB_QUEUE_URL: "https://sqs/jobs.fifo",
          DATABASE_SECRET_ARN: "arn:db",
          DATABASE_NAME: "lgtmoose",
          GITHUB_APP_SECRET_ARN: "arn:app",
          ...cloudSignal,
        }),
      ).toMatchObject({ allowedOrgs: [], multiTenant: true });
      expect(
        readLearningsSyncEnv({
          DATABASE_SECRET_ARN: "arn:db",
          DATABASE_NAME: "lgtmoose",
          GITHUB_APP_SECRET_ARN: "arn:app",
          ...cloudSignal,
        }),
      ).toMatchObject({ allowedOrgs: [], multiTenant: true });
    }

    const personal = parseDeployConfig({
      allowedOrgs: ["acme"],
      providers: [
        { id: "mine", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
    });
    expect(() =>
      readReviewSettings({
        LGTMOOSE_PROFILE: "cloud",
        LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(personal),
      }),
    ).toThrow(/Cloud mode/);
  });
});
