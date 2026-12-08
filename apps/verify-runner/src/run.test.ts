import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINIMAL_PATH } from "./process.js";
import { runVerify } from "./run.js";
import type { VerifyResult } from "./result.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));

// Browser tests run wherever Playwright's Chromium can start. LGTMOOSE_TEST_BROWSER=1 (the CI job
// that installs Chromium) makes a missing browser an error instead of a skip.
const browserRequired = process.env.LGTMOOSE_TEST_BROWSER === "1";
const browserAvailable = await canLaunchChromium();
if (browserRequired && !browserAvailable) {
  throw new Error("LGTMOOSE_TEST_BROWSER=1, but Playwright's Chromium couldn't start");
}

async function canLaunchChromium(): Promise<boolean> {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true, env: {} });
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

let outputDir: string;
beforeAll(() => {
  outputDir = mkdtempSync(join(tmpdir(), "verify-runner-test-"));
});
afterAll(() => {
  rmSync(outputDir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

interface InputOptions {
  fixture: string;
  port: number;
  scenarios: unknown[];
  env?: Record<string, string>;
  requiredEnv?: string[];
  args?: string[];
  readyTimeoutMs?: number;
  limits?: Record<string, number>;
}

function inputFor(options: InputOptions) {
  return {
    version: 1,
    checkoutDir: join(FIXTURES, options.fixture),
    app: {
      // argv form, so the fixture runs with this Node without relying on PATH.
      start: [process.execPath, "server.mjs", String(options.port), ...(options.args ?? [])],
      baseUrl: `http://127.0.0.1:${options.port}`,
      ...(options.requiredEnv ? { requiredEnv: options.requiredEnv } : {}),
    },
    ready: { url: "/health", timeoutMs: options.readyTimeoutMs ?? 10_000 },
    env: options.env ?? {},
    scenarios: { version: 1, scenarios: options.scenarios },
    limits: { stepTimeoutMs: 3000, totalTimeoutMs: 60_000, ...options.limits },
  };
}

const SECRETS = {
  SHOP_API_KEY: "sk-test-4f9a0c1d2e",
  DB_PASSWORD: "correct-horse-battery",
  // Shorter than 6 characters: redacted where it stands as a whole token.
  REGION_PIN: "zq81",
};

/** Asserts that no env value appears anywhere in the result, as it would be written. */
function expectNoEnvValues(result: VerifyResult, env: Record<string, string>) {
  const written = JSON.stringify(result);
  for (const [name, value] of Object.entries(env)) {
    if (value.length >= 6) expect(written, name).not.toContain(value);
    else expect(written, name).not.toMatch(new RegExp(`(?<![A-Za-z0-9_])${value}(?![A-Za-z0-9_])`));
  }
}

/** Whether a process is still running: gone, or a zombie waiting to be reaped, is not. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

async function waitUntilGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 20 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !pidAlive(pid);
}

const cartScenario = {
  id: "cart-total",
  title: "Adding two items shows a total of 20",
  steps: [
    { action: "navigate", url: "/" },
    { action: "expect_visible", target: { role: "heading", name: "Moose shop" } },
    { action: "fill", target: { label: "Quantity" }, value: "2" },
    { action: "select", target: { label: "Size" }, option: "Large" },
    { action: "click", target: { role: "button", name: "Add to cart" } },
    { action: "expect_text", target: { testId: "total" }, text: "Total: 20", exact: true },
    { action: "expect_text", target: { testId: "size" }, text: "Large" },
    { action: "screenshot", name: "cart-total" },
  ],
};

const navigationScenario = {
  id: "cart-page",
  title: "The cart page opens from the shop",
  steps: [
    { action: "navigate", url: "/" },
    { action: "click", target: { role: "link", name: "View cart" } },
    { action: "wait_for", target: { role: "heading", name: "Your cart" } },
    { action: "expect_url", url: "/cart" },
    { action: "press", key: "Tab" },
    { action: "expect_status", url: "/health", status: 200 },
    { action: "expect_status", url: "/admin", method: "HEAD", status: 403 },
    { action: "expect_text", target: { text: "Back to the shop" }, text: "Back" },
  ],
};

describe("runs that block before a browser opens", () => {
  it("blocks every scenario when the app never becomes ready, and kills its process group", async () => {
    const port = await freePort();
    const pidFile = join(outputDir, "never-ready.pid");
    const started = Date.now();
    const result = await runVerify(
      inputFor({
        fixture: "never-ready",
        port,
        scenarios: [cartScenario, navigationScenario],
        readyTimeoutMs: 1500,
        args: [pidFile],
      }),
      { outputDir },
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("app_not_ready");
    expect(result.summary).toEqual({ pass: 0, fail: 0, blocked: 2 });
    expect(result.scenarios.map((s) => [s.id, s.verdict, s.reason])).toEqual([
      ["cart-total", "blocked", "app_not_ready"],
      ["cart-page", "blocked", "app_not_ready"],
    ]);
    expect(result.appOutput.text).toContain("booting, forever");
    // The forked grandchild went with the group.
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(grandchild).toBeGreaterThan(0);
    expect(await waitUntilGone(grandchild)).toBe(true);
  }, 20_000);

  it("blocks with env_missing, without starting the app, when a required variable is missing", async () => {
    const port = await freePort();
    const env = { DB_PASSWORD: SECRETS.DB_PASSWORD };
    const result = await runVerify(
      inputFor({
        fixture: "needs-env",
        port,
        scenarios: [cartScenario],
        env,
        requiredEnv: ["SHOP_API_KEY", "DB_PASSWORD"],
      }),
      { outputDir },
    );
    expect(result.blocked).toEqual({
      reason: "env_missing",
      message: "Missing environment variables: SHOP_API_KEY.",
    });
    expect(result.scenarios[0]).toMatchObject({ verdict: "blocked", reason: "env_missing" });
    expect(result.appOutput.bytes).toBe(0);
  });

  it("blocks when the app exits for want of a variable, and redacts the env it printed", async () => {
    const port = await freePort();
    const env = { DB_PASSWORD: SECRETS.DB_PASSWORD, REGION_PIN: SECRETS.REGION_PIN };
    process.env.VERIFY_RUNNER_TEST_CANARY = "runner-only-canary-value";
    let result: VerifyResult;
    try {
      result = await runVerify(
        inputFor({ fixture: "needs-env", port, scenarios: [cartScenario], env }),
        { outputDir },
      );
    } finally {
      delete process.env.VERIFY_RUNNER_TEST_CANARY;
    }
    expect(result.blocked?.reason).toBe("app_exited");
    expect(result.scenarios[0]).toMatchObject({ verdict: "blocked", reason: "app_exited" });
    const output = result.appOutput.text;
    expect(output).toContain("SHOP_API_KEY is missing");
    // The app printed its env: every value is redacted, names are kept.
    expect(output).toContain(`"DB_PASSWORD":"[REDACTED]"`);
    expect(output).toContain(`"REGION_PIN":"[REDACTED]"`);
    expectNoEnvValues(result, env);
    // Only the given env and a minimal PATH reached the app: nothing from the runner's own.
    const printed = JSON.parse(/environment: (.*)/.exec(output)![1]!) as Record<string, string>;
    expect(Object.keys(printed).sort()).toEqual(["DB_PASSWORD", "PATH", "REGION_PIN"]);
    expect(printed.PATH).toBe(MINIMAL_PATH);
    expect(output).not.toContain("VERIFY_RUNNER_TEST_CANARY");
    expect(output).not.toContain("runner-only-canary-value");
  });

  it("blocks unparseable scenarios on their own and doesn't start the app for none", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [
          { id: "evil", title: "x", steps: [{ action: "navigate", url: "javascript:alert(1)" }] },
          {
            id: "offsite",
            title: "x",
            steps: [{ action: "navigate", url: "https://example.com/" }],
          },
        ],
      }),
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("scenarios_invalid");
    expect(result.scenarios.map((s) => [s.id, s.reason])).toEqual([
      ["evil", "scenario_invalid"],
      ["offsite", "scenario_invalid"],
    ]);
    expect(result.scenarios[1]!.errors?.join()).toMatch(/app's origin/);
    expect(result.appOutput.bytes).toBe(0);
  });

  it("blocks an input that isn't valid, without echoing its env values", async () => {
    const result = await runVerify(
      { version: 1, env: { TOKEN: "leaky-token-value", "BAD-NAME": "other-leaky-value" } },
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("input_invalid");
    expect(result.blocked?.errors?.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toMatch(/leaky/);
  });

  it("blocks a scenario document with the wrong version", async () => {
    const port = await freePort();
    const input = { ...inputFor({ fixture: "working", port, scenarios: [cartScenario] }) };
    input.scenarios = { version: 2, scenarios: [cartScenario] };
    const result = await runVerify(input, { outputDir });
    expect(result.blocked?.reason).toBe("scenarios_invalid");
  });

  it("blocks with browser_unavailable when Chromium can't start", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({ fixture: "working", port, scenarios: [cartScenario] }),
      { outputDir, launchBrowser: () => Promise.reject(new Error("no chromium here")) },
    );
    expect(result.blocked?.reason).toBe("browser_unavailable");
    expect(result.scenarios[0]).toMatchObject({
      verdict: "blocked",
      reason: "browser_unavailable",
    });
    expect(result.summary.pass).toBe(0);
  }, 20_000);
});

describe.skipIf(!browserAvailable)("scenarios in headless Chromium", () => {
  it("passes every scenario on the working app", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({ fixture: "working", port, scenarios: [cartScenario, navigationScenario] }),
      { outputDir },
    );
    expect(result.status).toBe("completed");
    expect(result.scenarios.map((s) => [s.id, s.verdict, s.message])).toEqual([
      ["cart-total", "pass", undefined],
      ["cart-page", "pass", undefined],
    ]);
    expect(result.summary).toEqual({ pass: 2, fail: 0, blocked: 0 });
    expect(result.scenarios[0]!.steps.every((step) => step.status === "pass")).toBe(true);
    const [shot] = result.scenarios[0]!.screenshots;
    expect(shot).toEqual({
      name: "cart-total",
      path: join("screenshots", "cart-total--cart-total.png"),
      mayShowEnvValues: true,
    });
    expect(existsSync(join(outputDir, shot!.path))).toBe(true);
    expect(result.timing.readyMs).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it("fails the scenario that hits the seeded bug, with the step and what it saw", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({ fixture: "seeded-bug", port, scenarios: [cartScenario, navigationScenario] }),
      { outputDir },
    );
    const [cart, navigation] = result.scenarios;
    expect(navigation!.verdict).toBe("pass");
    expect(cart!.verdict).toBe("fail");
    expect(cart!.message).toBe(
      'Step 6 failed: Expected the element with test id "total" to be "Total: 20", but it didn\'t within 3000 ms.',
    );
    const failed = cart!.steps[5]!;
    expect(failed).toMatchObject({ index: 5, action: "expect_text", status: "fail" });
    expect(failed.detail).toBe('It showed: "Total: 30"');
    expect(cart!.steps.slice(6).map((step) => step.status)).toEqual(["skipped", "skipped"]);
    expect(result.summary).toEqual({ pass: 1, fail: 1, blocked: 0 });
  }, 60_000);

  it("redacts env values the page shows, logs and requests", async () => {
    const port = await freePort();
    const env = { ...SECRETS };
    const result = await runVerify(
      inputFor({
        fixture: "needs-env",
        port,
        env,
        requiredEnv: ["SHOP_API_KEY"],
        scenarios: [
          {
            id: "key-shown",
            title: "The key check page shows no key",
            steps: [
              { action: "navigate", url: "/" },
              { action: "wait_for", target: { text: "Key check" } },
              { action: "expect_text", target: { testId: "key" }, text: "Key: none" },
            ],
          },
        ],
      }),
      { outputDir },
    );
    const [scenario] = result.scenarios;
    expect(scenario!.verdict).toBe("fail");
    expect(scenario!.steps[2]!.detail).toBe('It showed: "Key: [REDACTED]"');
    expect(scenario!.evidence.consoleErrors.map((e) => e.text)).toContain(
      "using key [REDACTED] with db [REDACTED]",
    );
    expect(scenario!.evidence.failedRequests.some((r) => r.url.includes("key=[REDACTED]"))).toBe(
      true,
    );
    expect(result.appOutput.text).toContain('"SHOP_API_KEY":"[REDACTED]"');
    expectNoEnvValues(result, env);
  }, 60_000);

  it("blocks a failing scenario whose connection to another host was refused", async () => {
    const port = await freePort();
    const closed = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [
          {
            id: "partner-offers",
            title: "Partner offers load",
            steps: [
              { action: "navigate", url: `/partner?port=${closed}` },
              { action: "expect_text", target: { testId: "partner" }, text: "Partner: loaded" },
            ],
          },
        ],
      }),
      { outputDir },
    );
    const [scenario] = result.scenarios;
    expect(scenario).toMatchObject({ verdict: "blocked", reason: "host_refused" });
    expect(scenario!.message).toMatch(/was refused \(net::ERR_CONNECTION_REFUSED\)/);
    expect(result.summary).toEqual({ pass: 0, fail: 0, blocked: 1 });
  }, 60_000);

  it("runs the good scenarios beside a refused one, and caps screenshots", async () => {
    const port = await freePort();
    const shots = (id: string) => ({
      id,
      title: id,
      steps: [
        { action: "navigate", url: "/" },
        { action: "screenshot", name: "one" },
      ],
    });
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        limits: { maxScreenshots: 1 },
        scenarios: [
          shots("first"),
          { id: "bad", title: "x", steps: [{ action: "click", target: { css: "#buy" } }] },
          shots("second"),
        ],
      }),
      { outputDir },
    );
    expect(result.scenarios.map((s) => [s.id, s.verdict])).toEqual([
      ["first", "pass"],
      ["bad", "blocked"],
      ["second", "pass"],
    ]);
    expect(result.scenarios[0]!.screenshots).toHaveLength(1);
    expect(result.scenarios[2]!.screenshots).toHaveLength(0);
    expect(result.scenarios[2]!.steps[1]!.message).toMatch(/screenshot limit/);
  }, 60_000);
});
