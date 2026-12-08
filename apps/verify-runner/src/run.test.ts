import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINIMAL_PATH } from "./process.js";
import type { VerifyResult } from "./result.js";
import { runVerify } from "./run.js";
import {
  browserAvailable,
  cartScenario,
  expectNoEnvValues,
  freePort,
  inputFor,
  navigationScenario,
  waitUntilGone,
  waitingScenario,
} from "./test-helpers.js";

let outputDir: string;
beforeAll(() => {
  outputDir = mkdtempSync(join(tmpdir(), "verify-runner-test-"));
});
afterAll(() => {
  rmSync(outputDir, { recursive: true, force: true });
});

const SECRETS = {
  // A space and a slash: Chromium encodes the space in a fetch URL but not the slash, and a GET
  // form writes `+` and `%2F`.
  SHOP_API_KEY: "top secret/key-ABCDEFGHIJKLMNOP",
  DB_PASSWORD: "correct-horse-battery",
  // Shorter than 6 characters: redacted where it stands as a whole token.
  REGION_PIN: "zq81",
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

  it("refuses NUL in an env value without quoting it, and writes a result", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [cartScenario],
        env: { TOKEN: "topsecret\0value" },
      }),
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("input_invalid");
    expect(result.blocked?.errors).toEqual(["env.TOKEN: must not contain NUL characters"]);
    expect(JSON.stringify(result)).not.toMatch(/topsecret/);
  });

  it("refuses an empty program name in setup", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({ fixture: "working", port, scenarios: [cartScenario], setup: [[""]] }),
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("input_invalid");
  });

  it("blocks with input_invalid, in its own words, when the start command can't start", async () => {
    const port = await freePort();
    const input = inputFor({ fixture: "working", port, scenarios: [cartScenario] });
    input.app.start = ["/nonexistent/topsecret-binary"];
    const result = await runVerify(input, { outputDir });
    expect(result.blocked).toEqual({
      reason: "input_invalid",
      message: "The start command couldn't start: the command wasn't found.",
    });
  });

  it("blocks with input_invalid when a setup command can't start", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [cartScenario],
        setup: [["/nonexistent/topsecret-binary"]],
      }),
      { outputDir },
    );
    expect(result.blocked?.message).toBe(
      "Setup command 1 couldn't start: the command wasn't found.",
    );
  });

  it("gives every scenario a unique, stable id", async () => {
    const port = await freePort();
    const bad = { id: "dup", title: "x", steps: [{ action: "click", target: { css: "#a" } }] };
    const ok = (id: string) => ({ id, title: id, steps: [{ action: "navigate", url: "/" }] });
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        // A refused scenario first, with an id a valid one uses; a duplicate; and a refused one
        // with no id, which once took the name scenario-N that a real id can have.
        scenarios: [bad, ok("dup"), ok("dup"), { title: "no id" }, ok("scenario-4"), ok("lone")],
      }),
      { outputDir, launchBrowser: () => Promise.reject(new Error("not needed")) },
    );
    const ids = result.scenarios.map((s) => s.id);
    expect(ids).toEqual(["dup#1", "dup", "dup#3", "scenario#4", "scenario-4", "lone"]);
    expect(new Set(ids).size).toBe(ids.length);
  }, 20_000);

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
  it("passes every scenario on the working app, and kills its process group after", async () => {
    const port = await freePort();
    const pidFile = join(outputDir, "working.pid");
    // Short env values that match the runner's own words and numbers: they mustn't blank out
    // verdicts, step numbers, ids or paths.
    const env = { WORD: "pass", ONE: "1", TWO: "02", ACTION: "click" };
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        env,
        args: [pidFile],
        scenarios: [cartScenario, navigationScenario],
      }),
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
      path: join("screenshots", "01-08-cart-total.png"),
      mayShowEnvValues: true,
    });
    expect(existsSync(join(outputDir, shot!.path))).toBe(true);
    // As private as the result: it may show an env value.
    expect(statSync(join(outputDir, shot!.path)).mode & 0o777).toBe(0o600);
    expect(result.scenarios[1]!.steps[1]!.step.action).toBe("click");
    expect(result.timing.readyMs).toBeGreaterThanOrEqual(0);
    // The run ended normally, and the app's forked grandchild went with its group.
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(await waitUntilGone(grandchild)).toBe(true);
  }, 60_000);

  it("fails the scenario that hits the seeded bug, even beside refused third-party assets", async () => {
    const port = await freePort();
    const closed = await freePort();
    // The page also loads a stylesheet, an image and a script from a host that refuses them.
    const cart = {
      ...cartScenario,
      steps: [{ action: "navigate", url: `/?asset=${closed}` }, ...cartScenario.steps.slice(1)],
    };
    const result = await runVerify(
      inputFor({
        fixture: "seeded-bug",
        port,
        env: { STEP: "6" },
        scenarios: [cart, navigationScenario],
      }),
      { outputDir },
    );
    const [failedCart, navigation] = result.scenarios;
    expect(navigation!.verdict).toBe("pass");
    expect(failedCart!.verdict).toBe("fail");
    expect(failedCart!.message).toBe(
      'Step 6 failed: Expected the element with test id "total" to be "Total: 20", but it didn\'t within 3000 ms.',
    );
    const failed = failedCart!.steps[5]!;
    expect(failed).toMatchObject({ index: 5, action: "expect_text", status: "fail" });
    expect(failed.detail).toBe('It showed: "Total: 30"');
    expect(failedCart!.steps.slice(6).map((step) => step.status)).toEqual(["skipped", "skipped"]);
    expect(failedCart!.evidence.refusedOrigins).toEqual([`http://127.0.0.1:${closed}`]);
    expect(result.summary).toEqual({ pass: 1, fail: 1, blocked: 0 });
  }, 60_000);

  it("redacts env values the page shows, logs, encodes and requests", async () => {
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
            id: "key-form",
            title: "The key form sends",
            steps: [
              { action: "navigate", url: "/" },
              { action: "wait_for", target: { text: "Key check" } },
              // A GET form: the key goes out as top+secret%2Fkey-...
              { action: "click", target: { role: "button", name: "Send" } },
              { action: "expect_text", target: { text: "nothing" }, text: "nothing" },
            ],
          },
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
    const [form, shown] = result.scenarios;
    expect(form!.verdict).toBe("fail");
    expect(shown!.verdict).toBe("fail");
    expect(shown!.steps[2]!.detail).toBe('It showed: "Key: [REDACTED]"');
    const consoleText = shown!.evidence.consoleErrors.map((e) => e.text);
    expect(consoleText).toContain("using key [REDACTED] with db [REDACTED]");
    expect(consoleText).toContain("as base64 [REDACTED] and escaped [REDACTED]");
    // The 980 x's and the key straddle the 1000-character cut: redacted before it's cut.
    expect(consoleText.some((t) => /^x{980}\[REDACTED\]/.test(t))).toBe(true);
    const urls = [...form!.evidence.failedRequests, ...shown!.evidence.failedRequests].map(
      (r) => r.url,
    );
    expect(urls.some((url) => url.includes("/api/echo?key=[REDACTED]"))).toBe(true);
    expect(urls.some((url) => url.includes("/api/form?k=[REDACTED]"))).toBe(true);
    expect(result.appOutput.text).toContain('"SHOP_API_KEY":"[REDACTED]"');
    expect(result.appOutput.text).toContain("key forms: [REDACTED] [REDACTED] [REDACTED]");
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
    expect(scenario!.message).toMatch(/needed http:\/\/127\.0\.0\.1:\d+, which was refused/);
    expect(scenario!.evidence.failedRequests[0]?.error).toBe("net::ERR_CONNECTION_REFUSED");
    expect(result.summary).toEqual({ pass: 0, fail: 0, blocked: 1 });
  }, 60_000);

  it("blocks with time_limit, not fail, when the run's total time runs out during a step", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [waitingScenario, navigationScenario],
        limits: { totalTimeoutMs: 5000, stepTimeoutMs: 60_000 },
      }),
      { outputDir },
    );
    const [waiting, after] = result.scenarios;
    expect(waiting).toMatchObject({ verdict: "blocked", reason: "time_limit" });
    expect(waiting!.steps[1]!.status).toBe("blocked");
    expect(after).toMatchObject({ verdict: "blocked", reason: "time_limit" });
    expect(result.summary.fail).toBe(0);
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
