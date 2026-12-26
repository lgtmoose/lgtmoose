import { describe, expect, it } from "vitest";
import { chainConfigEnv, parseDeployConfig, PERSONAL_PROVIDERS_ENV } from "@lgtmoose/config";
import {
  bootstrapRefusalFor,
  bootstrapRefusalOf,
  startBootstraps,
  type BootstrapStarter,
} from "./bootstrap-start.js";
import type { Bootstrap, BootstrapRequest } from "./bootstrap-store.js";

function row(id: string, repo: string): Bootstrap {
  return {
    id,
    repo,
    requestedBy: "dev",
    status: "requested",
    maxPrs: 200,
    maxCostUsd: 1000,
    beforePr: undefined,
    oldestPrRead: undefined,
    prsRead: 0,
    commentsRead: 0,
    proposed: 0,
    costUsd: 0,
    capped: false,
    executionArn: undefined,
    error: undefined,
    createdAt: new Date(),
    finishedAt: undefined,
  };
}

function starter(requested: Bootstrap[], incoming?: BootstrapStarter["incoming"]) {
  const asked: BootstrapRequest[] = [];
  const started: { name: string; input: unknown }[] = [];
  const failed: { id: string; error: string }[] = [];
  const deps: BootstrapStarter = {
    store: {
      async request(input) {
        asked.push(input);
        return { created: true, bootstrap: row("new", input.repo) };
      },
      requested: async () => requested,
      start: async () => true,
      async fail(id, error) {
        failed.push({ id, error });
      },
      failStale: async () => 0,
    },
    async startExecution(name, input) {
      started.push({ name, input });
      return `arn:${name}`;
    },
    ...(incoming === undefined ? {} : { incoming }),
    maxCostUsd: 5,
  };
  return { deps, asked, started, failed };
}

describe("startBootstraps", () => {
  it("starts a requested bootstrap on its repository's installation", async () => {
    const t = starter([row("b1", "acme/shop")]);
    const count = await startBootstraps(
      t.deps,
      new Map([["acme/shop", 42]]),
      true,
      new Date(),
      () => undefined,
    );
    expect(count).toBe(1);
    expect(t.started).toEqual([
      {
        name: "bootstrap-b1",
        input: { bootstrapId: "b1", installationId: 42, repo: "acme/shop", debounceSeconds: 0 },
      },
    ]);
  });

  it("fails each requested one, unstarted, in a deployment with only personal providers", async () => {
    const t = starter([row("b1", "acme/shop"), row("b2", "acme/web")]);
    const count = await startBootstraps(
      { ...t.deps, refusal: "only personal providers" },
      new Map([
        ["acme/shop", 42],
        ["acme/web", 42],
      ]),
      true,
      new Date(),
      () => undefined,
    );
    expect(count).toBe(0);
    expect(t.started).toEqual([]);
    expect(t.failed).toEqual([
      { id: "b1", error: "only personal providers" },
      { id: "b2", error: "only personal providers" },
    ]);
  });

  it("reads the refusal from the stack's environment: only personal providers, nothing shared", () => {
    const env = (providers: object[]) => ({
      [PERSONAL_PROVIDERS_ENV]: chainConfigEnv(
        parseDeployConfig({ region: "eu-west-1", allowedOrgs: ["acme"], providers }),
      ),
    });
    const mine = {
      id: "mine",
      harness: "claude-code",
      auth: "oauth-token",
      credentials: "personal",
    };
    const shared = { id: "claude", harness: "claude-code", auth: "oauth-token" };
    expect(bootstrapRefusalOf(env([mine])).refusal).toContain(
      'add a provider with credentials: "shared"',
    );
    expect(bootstrapRefusalOf(env([shared, mine]))).toEqual({});
    // No personal provider: the variable isn't set.
    expect(bootstrapRefusalOf({})).toEqual({});
  });

  it("works the refusal out from a deployment's config, as compose has it, with no environment", () => {
    const config = (providers: object[]) =>
      parseDeployConfig({ region: "eu-west-1", allowedOrgs: ["acme"], providers });
    const mine = {
      id: "mine",
      harness: "claude-code",
      auth: "oauth-token",
      credentials: "personal",
    };
    const shared = { id: "claude", harness: "claude-code", auth: "oauth-token" };
    expect(bootstrapRefusalFor(config([mine])).refusal).toContain(
      'add a provider with credentials: "shared"',
    );
    expect(bootstrapRefusalFor(config([shared, mine]))).toEqual({});
    expect(bootstrapRefusalFor(config([shared]))).toEqual({});
    expect(bootstrapRefusalFor(undefined)).toEqual({});
  });

  it("fails one on a repository the App isn't installed on, but only when every installation was read", async () => {
    const complete = starter([row("b1", "other/repo")]);
    await startBootstraps(complete.deps, new Map(), true, new Date(), () => undefined);
    expect(complete.failed[0]?.error).toContain("isn't installed on other/repo");
    const partial = starter([row("b1", "other/repo")]);
    await startBootstraps(partial.deps, new Map(), false, new Date(), () => undefined);
    expect(partial.failed).toEqual([]);
    expect(partial.started).toEqual([]);
  });

  it("fails one on a repository that was turned off, whatever was read, and starts the others", async () => {
    for (const complete of [true, false]) {
      const t = starter([row("b1", "acme/off"), row("b2", "acme/shop")]);
      const installations = new Map([
        ["acme/off", 42],
        ["acme/shop", 42],
      ]);
      const off = new Set(["acme/off"]);
      const count = await startBootstraps(
        t.deps,
        installations,
        complete,
        new Date(),
        () => undefined,
        off,
      );
      expect(count).toBe(1);
      expect(t.started.map(({ name }) => name)).toEqual(["bootstrap-b2"]);
      expect(t.failed).toEqual([
        { id: "b1", error: expect.stringContaining("acme/off is turned off") as string },
      ]);
    }
  });

  it("takes in the CLI's requests, never above the deployment's cost cap", async () => {
    const t = starter([], async () => [
      { version: 1, repo: "acme/shop", maxPrs: 50, maxCostUsd: 20 },
      { version: 1, repo: "acme/api", resume: true },
    ]);
    await startBootstraps(t.deps, new Map(), true, new Date(), () => undefined);
    expect(t.asked).toEqual([
      { repo: "acme/shop", requestedBy: "operator", maxPrs: 50, maxCostUsd: 5 },
      { repo: "acme/api", requestedBy: "operator", maxPrs: 200, maxCostUsd: 5, resume: true },
    ]);
  });
});
