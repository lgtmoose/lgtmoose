import { readdirSync, readFileSync } from "node:fs";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildGatewayRateLimitedEmf, buildGatewaySpamBlockedEmf } from "./abuse-guard.js";
import { createApp } from "./app.js";
import { ROUTES } from "./paths.js";
import { signBody } from "./signature.js";

/**
 * CloudWatch publishes a metric from an embedded-metric-format (EMF) log line only when the line
 * has a numeric field named after it. These lines are written by hand, so this test builds each
 * one and checks every metric it declares has its value, and every dimension a string (NIC-1868).
 */

const NOW = new Date("2026-12-01T10:00:00.000Z");
const SECRET = "emf-test-secret";

/** What stops CloudWatch publishing a line's metrics; empty when it publishes them all. */
function unpublished(line: Record<string, unknown>): string[] {
  const aws = line._aws as { CloudWatchMetrics?: unknown } | undefined;
  const directives = aws?.CloudWatchMetrics;
  if (!Array.isArray(directives) || directives.length === 0) return ["no CloudWatchMetrics"];
  const problems: string[] = [];
  for (const directive of directives as {
    Dimensions?: string[][];
    Metrics?: { Name: string }[];
  }[]) {
    for (const { Name } of directive.Metrics ?? []) {
      const value = line[Name];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        problems.push(`metric ${Name} has no numeric value`);
      }
    }
    for (const key of (directive.Dimensions ?? []).flat()) {
      if (typeof line[key] !== "string") problems.push(`dimension ${key} is not a string`);
    }
  }
  return problems;
}

interface Builder {
  /** The source file, under src/, that holds the hand-written EMF block. */
  file: string;
  name: string;
  lines: () => Promise<Record<string, unknown>[]>;
}

/** One entry per `CloudWatchMetrics` block in gateway's source. */
const BUILDERS: Builder[] = [
  {
    file: "abuse-guard.ts",
    name: "buildGatewayRateLimitedEmf",
    lines: async () => [
      buildGatewayRateLimitedEmf({
        event: "pull_request",
        deliveryId: "delivery-1",
        installationId: 42,
        retryAfterSeconds: 30,
        limitPerMin: 60,
        now: NOW,
      }),
    ],
  },
  {
    file: "abuse-guard.ts",
    name: "buildGatewaySpamBlockedEmf",
    lines: async () => [
      buildGatewaySpamBlockedEmf({
        event: "installation",
        deliveryId: "delivery-1",
        reason: "excessive_installation_repos",
        installationId: 42,
        repoCount: 900,
        now: NOW,
      }),
    ],
  },
  {
    file: "routes/webhooks.ts",
    name: "webhook ignored (Cloud)",
    lines: async () => {
      const logged: Record<string, unknown>[] = [];
      const app = createApp(
        { version: "test", trustProxyHops: 0 },
        {
          secrets: { get: async () => SECRET },
          queue: { send: async () => undefined },
          allowedOrgs: [],
          cloudInstallations: true,
          log: (_message, fields) => {
            logged.push(fields ?? {});
          },
          now: () => NOW,
        },
      );
      // A status delivery with no installation is ignored.
      const body = JSON.stringify({
        sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        repository: { full_name: "Example-Org/service", owner: { login: "Example-Org" } },
      });
      const res = await request(app)
        .post(ROUTES.githubWebhook)
        .set("content-type", "application/json")
        .set("x-github-event", "status")
        .set("x-github-delivery", "72d3162e-cc78-11e3-81ab-4c9367dc0958")
        .set("x-hub-signature-256", signBody(body, SECRET))
        .send(body);
      expect(res.status).toBe(200);
      return logged.filter((fields) => "_aws" in fields);
    },
  },
];

describe("embedded-metric-format lines", () => {
  it.each(BUILDERS)("$name declares only metrics it carries a value for", async (builder) => {
    const lines = await builder.lines();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(unpublished(line)).toEqual([]);
  });

  it("covers every CloudWatchMetrics block in gateway's source", () => {
    const src = new URL(".", import.meta.url);
    const blocks = new Map<string, number>();
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const count = readFileSync(new URL(file, src), "utf8").split("CloudWatchMetrics:").length - 1;
      if (count > 0) blocks.set(file, count);
    }
    const covered = new Map<string, number>();
    for (const { file } of BUILDERS) covered.set(file, (covered.get(file) ?? 0) + 1);
    expect(Object.fromEntries(covered)).toEqual(Object.fromEntries(blocks));
  });
});
