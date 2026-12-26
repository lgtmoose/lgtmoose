import { describe, expect, it } from "vitest";
import { causeOf } from "./run.js";

describe("causeOf", () => {
  it("keeps the underlying error in front of a long query", () => {
    const cause = "unable to get local issuer certificate";
    const error = new Error(`Failed query: ${"x".repeat(1500)}`);
    error.cause = new Error(cause);
    const text = causeOf(error);
    expect(text.startsWith(cause)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain("Failed query");
  });

  it("leaves out a nested message that the outer message already has", () => {
    const error = new Error("unable to get local issuer certificate");
    error.cause = new Error("unable to get local issuer certificate");
    expect(causeOf(error)).toBe("unable to get local issuer certificate");
  });

  it("redacts a credential in the underlying error and keeps the rest", () => {
    const error = new Error("Failed query: select 1");
    error.cause = new Error(
      "connection failed, password=hunter2secret, host refused the certificate",
    );
    const text = causeOf(error);
    expect(text).not.toContain("hunter2secret");
    expect(text).toContain("[redacted secret value]");
    expect(text).toContain("host refused the certificate");
  });

  it("leaves out a failed query's parameters, also in the underlying error (NIC-2504)", () => {
    const query = new Error("Failed query: insert into t values($1)\nparams: FAKE\nparams: VALUE", {
      cause: new Error("connection terminated"),
    });
    expect(causeOf(query)).toBe("connection terminated\nFailed query: insert into t values($1)");
    const wrapped = causeOf(new Error("the output couldn't be read", { cause: query }));
    expect(wrapped).toBe("Failed query: insert into t values($1)\nthe output couldn't be read");
  });

  it("redacts a private key in the underlying error", () => {
    const error = new Error("Failed query: select 1");
    error.cause = new Error(
      "-----BEGIN PRIVATE KEY-----\nsecretkeymaterial\n-----END PRIVATE KEY-----",
    );
    const text = causeOf(error);
    expect(text).not.toContain("secretkeymaterial");
    expect(text).toContain("[redacted private key]");
  });
});

describe("runCommand multi-tenant propagation", () => {
  const TENANT_A = "11111111-1111-4111-8111-111111111111";

  it("attaches tenantId to PrepareOutput when provided", async () => {
    const { runCommand } = await import("./run.js");
    const succeeded: unknown[] = [];
    const deps = {
      runs: {
        startRun: async () => ({ runId: "run-1", pullRequestId: "pr-1", headSha: "a".repeat(40) }),
        supersedeRun: async () => undefined,
        failRun: async () => undefined,
      },
      github: async () => ({
        reader: {
          pull: async () => ({
            number: 1,
            title: "t",
            body: "",
            author: "alice",
            authorType: "human",
            baseRef: "main",
            headRef: "feat",
            baseSha: "b".repeat(40),
            headSha: "c".repeat(40),
            state: "open",
            draft: false,
            labels: [],
          }),
        },
      }),
      tokens: {
        succeed: async (_token: string, output: unknown) => {
          succeeded.push(output);
        },
        fail: async () => undefined,
      },
      executionStatus: async () => "RUNNING" as const,
      heartbeat: async () => undefined,
      taskArn: async () => undefined,
      taskStatus: async () => undefined,
      log: () => undefined,
    } as unknown as Parameters<typeof runCommand>[0];

    await runCommand(
      deps,
      {
        command: "prepare",
        executionArn: "arn:exec",
        taskToken: "tok",
        job: JSON.stringify({
          kind: "pr_opened",
          deliveryId: "d-1",
          installationId: 7,
          tenantId: TENANT_A,
          repo: "acme/shop",
          prNumber: 1,
          headSha: "a".repeat(40),
          actor: "alice",
          receivedAt: "2026-12-11T10:00:00Z",
        }),
      },
      {
        model: "",
        batchTimeoutMs: 60_000,
        shadow: true,
        batchStaggerSeconds: 15,
      },
      TENANT_A,
    );

    expect(succeeded).toEqual([
      {
        runId: "run-1",
        superseded: true,
        batches: [],
        staggerSeconds: 15,
        tenantId: TENANT_A,
      },
    ]);
  });
});
