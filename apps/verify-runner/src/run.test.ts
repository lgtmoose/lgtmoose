import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchChromium } from "./browser.js";
import { MINIMAL_PATH, killAllProcessGroups } from "./process.js";
import type { VerifyResult } from "./result.js";
import { runVerify } from "./run.js";
import {
  browserAvailable,
  cartScenario,
  expectNoEnvValues,
  freePort,
  inputFor,
  navigationScenario,
  REFUSED_HOST,
  SLOW_SETUP,
  waitUntilGone,
  waitingScenario,
} from "./test-helpers.js";

let outputDir: string;
beforeAll(() => {
  outputDir = mkdtempSync(join(tmpdir(), "verify-runner-test-"));
});
// A run cut short by a failed or timed-out test still has its process groups stopped.
afterAll(() => {
  killAllProcessGroups();
  rmSync(outputDir, { recursive: true, force: true });
});

const SECRETS = {
  // A space and a slash: Chromium encodes the space in a fetch URL but not the slash, and a GET
  // form writes `+` and `%2F`.
  SHOP_API_KEY: "top secret/key-ABCDEFGHIJKLMNOP",
  DB_PASSWORD: "correct-horse-battery",
  // Shorter than 6 characters: redacted where it stands as a whole token.
  REGION_PIN: "zq81",
  // Whitespace the app trims, or the page collapses.
  TRAILING_SPACE: "trailing-space-secret ",
  TRAILING_CR: "trailing-cr-secret\r",
  TAB_SECRET: "pass\tword123",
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
    // An env value that's a word of the runner's own message mustn't blank it out.
    const input = inputFor({
      fixture: "working",
      port,
      scenarios: [cartScenario],
      env: { WORD: "command" },
    });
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
        env: { WORD: "command" },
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
    input.scenarios = { version: 3, scenarios: [cartScenario] };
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
    // The page also loads a stylesheet, an image and a script, and sends a tracking pixel on add
    // to cart (during the failing step's window), from a host that's refused.
    const cart = {
      ...cartScenario,
      steps: [
        { action: "navigate", url: `/?asset=${REFUSED_HOST}` },
        ...cartScenario.steps.slice(1),
      ],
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
    expect(failedCart!.evidence.refusedOrigins).toEqual([`http://${REFUSED_HOST}`]);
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
            id: "tab-shown",
            title: "The tab value shows",
            steps: [
              { action: "navigate", url: "/" },
              { action: "expect_text", target: { testId: "tab" }, text: "Tab: none" },
            ],
          },
          {
            id: "split-shown",
            title: "The split value shows",
            steps: [
              { action: "navigate", url: "/" },
              { action: "expect_text", target: { testId: "split" }, text: "Split: none" },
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
    const [form, tab, split, shown] = result.scenarios;
    // innerText shows the tab as one space; the value is still found.
    expect(tab!.steps[1]!.detail).toBe('It showed: "Tab: [REDACTED]"');
    // A zero-width no-break space and a line separator are stripped, not shown as a space.
    expect(split!.steps[1]!.detail).toBe('It showed: "Split: [REDACTED] and [REDACTED]"');
    // Both trimmed values, side by side, are one redacted stretch.
    expect(result.appOutput.text).toContain("trimmed: [REDACTED]\n");
    expect(form!.verdict).toBe("fail");
    expect(shown!.verdict).toBe("fail");
    expect(shown!.steps[2]!.detail).toBe('It showed: "Key: [REDACTED]"');
    const consoleText = shown!.evidence.consoleErrors.map((e) => e.text);
    expect(consoleText).toContain("using key [REDACTED] with db [REDACTED]");
    expect(consoleText).toContain("as base64 [REDACTED] and escaped [REDACTED]");
    expect(consoleText).toContain("hidden[REDACTED]end");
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

  it("types a fill's value from the env, and redacts it from everything the run reports", async () => {
    const port = await freePort();
    // A space and a slash, so the page's request percent-encodes it.
    const password = "moose pass/2026";
    const env = { VERIFY_LOGIN_PASSWORD: password, VERIFY_LOGIN_PIN: "1234567" };
    const fill = (name: string) => ({
      action: "fill",
      target: { label: "Password" },
      fromEnv: name,
    });
    const signIn = [
      { action: "navigate", url: "/" },
      fill("VERIFY_LOGIN_PASSWORD"),
      { action: "click", target: { role: "button", name: "Sign in" } },
    ];
    const result = await runVerify(
      inputFor({
        fixture: "login",
        port,
        scenarioVersion: 2,
        env: { ...env, VERIFY_LOGIN_EMPTY: "" },
        scenarios: [
          {
            id: "signed-in-shown",
            title: "Signing in shows a welcome",
            steps: [
              ...signIn,
              { action: "screenshot", name: "signed-in" },
              { action: "expect_text", target: { testId: "who" }, text: "Welcome" },
            ],
          },
          {
            id: "signed-in-twice",
            title: "The signed-in line is clickable",
            // Two paragraphs match: Playwright's error lists both, with their text.
            steps: [...signIn, { action: "click", target: { text: "Signed in as" } }],
          },
          {
            id: "absent",
            title: "A missing variable",
            steps: [{ action: "navigate", url: "/" }, fill("VERIFY_LOGIN_ABSENT")],
          },
          {
            id: "empty",
            title: "An empty variable",
            steps: [{ action: "navigate", url: "/" }, fill("VERIFY_LOGIN_EMPTY")],
          },
          {
            id: "short",
            title: "A short variable",
            steps: [{ action: "navigate", url: "/" }, fill("VERIFY_LOGIN_PIN")],
          },
        ],
      }),
      { outputDir },
    );
    const [shown, twice, absent, empty, short] = result.scenarios;

    // The step echo names the variable, never its value.
    expect(shown!.steps[1]).toMatchObject({
      action: "fill",
      status: "pass",
      step: fill("VERIFY_LOGIN_PASSWORD"),
    });
    expect(shown!.verdict).toBe("fail");
    expect(shown!.screenshots).toHaveLength(1);
    expect(shown!.steps[4]!.detail).toBe('It showed: "Signed in as [REDACTED]"');
    expect(shown!.evidence.consoleErrors.map((e) => e.text)).toContain(
      "sign-in failed for [REDACTED]",
    );
    expect(shown!.evidence.failedRequests).toContainEqual({
      method: "GET",
      url: `http://127.0.0.1:${port}/api/sign-in?password=[REDACTED]`,
      status: 401,
    });
    expect(result.appOutput.text).toContain("sign-in attempt with [REDACTED]\n");

    expect(twice!.verdict).toBe("fail");
    expect(twice!.steps[3]!.detail).toMatch(/strict mode violation/);
    expect(twice!.steps[3]!.detail).toContain("Signed in as [REDACTED]");

    expect(absent).toMatchObject({
      verdict: "blocked",
      reason: "env_missing",
      message:
        "Step 2 fills VERIFY_LOGIN_ABSENT, which is missing or empty in the run's environment.",
      steps: [],
    });
    expect(empty).toMatchObject({ verdict: "blocked", reason: "env_missing", steps: [] });
    expect(short).toMatchObject({
      verdict: "blocked",
      reason: "env_value_short",
      message: "Step 2 fills VERIFY_LOGIN_PIN, whose value is shorter than 8 characters.",
      steps: [],
    });
    expect(result.summary).toEqual({ pass: 0, fail: 2, blocked: 3 });
    expectNoEnvValues(result, env);
  }, 60_000);

  it("blocks a failure only when the failing step depended on a refused host off loopback", async () => {
    const port = await freePort();
    const closed = await freePort();
    const partner = (id: string, query: string) => ({
      id,
      title: `Partner offers load (${id})`,
      steps: [
        { action: "navigate", url: `/partner?${query}` },
        { action: "expect_text", target: { testId: "partner" }, text: "Partner: loaded" },
      ],
    });
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [
          // Data fetched from a refused host: blocked.
          partner("by-fetch", `host=${REFUSED_HOST}`),
          // A refused WebSocket never fails as a request; it's still the data the step needed.
          partner("by-websocket", `host=${REFUSED_HOST}&via=websocket`),
          // A refused iframe is a navigation, but not the page's: the failure stands.
          partner("by-frame", `host=${REFUSED_HOST}&via=frame`),
          // Nothing on loopback is behind the egress policy: a refused connection there is the
          // app's own failure, and no refused origin is listed.
          partner("on-loopback", `host=127.0.0.1:${closed}`),
          // A refused sendBeacon ping is analytics: the failure stands.
          partner("by-beacon", `host=${REFUSED_HOST}&via=beacon`),
        ],
        limits: { stepTimeoutMs: 3000 },
      }),
      { outputDir },
    );
    const byId = Object.fromEntries(result.scenarios.map((scenario) => [scenario.id, scenario]));
    expect(byId["by-fetch"]).toMatchObject({ verdict: "blocked", reason: "host_refused" });
    // The origin is the page's choice: it's in the evidence, never in the runner's message.
    expect(byId["by-fetch"]!.message).toMatch(/A host the step needed was refused/);
    expect(byId["by-fetch"]!.message).not.toContain(REFUSED_HOST);
    expect(byId["by-fetch"]!.evidence.refusedOrigins).toEqual([`http://${REFUSED_HOST}`]);
    expect(byId["by-fetch"]!.evidence.failedRequests[0]?.error).toBe("net::ERR_NAME_NOT_RESOLVED");
    expect(byId["by-websocket"]).toMatchObject({ verdict: "blocked", reason: "host_refused" });
    expect(byId["by-websocket"]!.evidence.refusedOrigins).toEqual([`ws://${REFUSED_HOST}`]);
    expect(byId["by-frame"]!.verdict).toBe("fail");
    expect(byId["by-frame"]!.evidence.refusedOrigins).toEqual([`http://${REFUSED_HOST}`]);
    expect(byId["on-loopback"]!.verdict).toBe("fail");
    expect(byId["on-loopback"]!.evidence.refusedOrigins).toEqual([]);
    expect(byId["on-loopback"]!.evidence.failedRequests[0]?.error).toBe(
      "net::ERR_CONNECTION_REFUSED",
    );
    expect(byId["by-beacon"]!.verdict).toBe("fail");
    expect(byId["by-beacon"]!.evidence.refusedOrigins).toEqual([`http://${REFUSED_HOST}`]);
    expect(result.summary).toEqual({ pass: 0, fail: 3, blocked: 2 });
  }, 90_000);

  it("keeps a refused data request after many refused images, and counts each origin once", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [
          {
            id: "after-images",
            title: "Partner offers load after many images",
            steps: [
              // 240 refused images, two from each of 120 hosts, then a refused data request. The
              // page's load event waits for all of them, so this step ends once they're refused.
              { action: "navigate", url: `/partner?host=${REFUSED_HOST}&images=120` },
              // Fails at once: nothing is left to wait for.
              { action: "expect_status", url: "/cart", status: 404 },
            ],
          },
        ],
        // Only a cap: 120 names can take a slow resolver more than a few seconds to refuse.
        limits: { stepTimeoutMs: 45_000 },
      }),
      { outputDir },
    );
    const [afterImages] = result.scenarios;
    // The navigation finished, so every request was refused before the scenario ended.
    expect(afterImages!.steps.map((step) => step.status)).toEqual(["pass", "fail"]);
    // The images don't push the data request out, and each origin past 20 is counted once.
    expect(afterImages).toMatchObject({ verdict: "blocked", reason: "host_refused" });
    expect(afterImages!.evidence.refusedOrigins).toHaveLength(20);
    expect(afterImages!.evidence.dropped.refusedOrigins).toBe(101);
  }, 90_000);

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

describe("every blocked reason, and the run's own limits", () => {
  it("refuses a ready URL off the app's origin the same way, whatever else the input holds", async () => {
    const port = await freePort();
    const offOrigin = (extra: Partial<ReturnType<typeof inputFor>>) => ({
      ...inputFor({ fixture: "working", port, scenarios: [cartScenario] }),
      ready: { url: "http://example.com/health", timeoutMs: 1000 },
      ...extra,
    });
    const missingEnv = offOrigin({
      app: { ...inputFor({ fixture: "working", port, scenarios: [] }).app, requiredEnv: ["NOPE"] },
    });
    const badScenarios = offOrigin({ scenarios: { version: 1, scenarios: [{ id: "Bad" }] } });
    for (const input of [missingEnv, badScenarios]) {
      const result = await runVerify(input, { outputDir });
      expect(result.blocked?.reason).toBe("input_invalid");
      expect(result.blocked?.errors).toEqual([
        "ready.url: must be a path or a URL on the app's origin",
      ]);
    }
  });

  it("writes a result for a 32 KiB env value, with the value redacted", async () => {
    const port = await freePort();
    const big = "v".repeat(16 * 1024) + "w".repeat(16 * 1024);
    const env = { BIG: big };
    const result = await runVerify(
      {
        ...inputFor({ fixture: "working", port, scenarios: [cartScenario], env }),
        // The value is quoted in an error too: a refused scenario holding it.
        scenarios: { version: 1, scenarios: [{ id: "x", title: big.slice(0, 400), steps: [] }] },
      },
      { outputDir },
    );
    expect(result.status).toBe("blocked");
    expect(result.blocked?.reason).toBe("scenarios_invalid");
    expect(JSON.stringify(result)).not.toContain("v".repeat(100));
  });

  it("blocks with checkout_missing when the checkout isn't a directory", async () => {
    const port = await freePort();
    const result = await runVerify(
      {
        ...inputFor({ fixture: "working", port, scenarios: [cartScenario] }),
        checkoutDir: join(outputDir, "no-such-checkout"),
      },
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("checkout_missing");
  });

  it("blocks with setup_failed, giving the exit code in the runner's own words", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [cartScenario],
        // An env value of "3" mustn't blank out the exit code in the message.
        env: { CODE: "3" },
        setup: [[process.execPath, "-e", "process.exit(Number(process.env.CODE))"]],
      }),
      { outputDir },
    );
    expect(result.blocked).toEqual({
      reason: "setup_failed",
      message: "Setup command 1 failed (exit code 3).",
    });
  });

  it("keeps setup_failed when a signal came as the run ended, and marks the result stopped", async () => {
    const port = await freePort();
    const controller = new AbortController();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [cartScenario],
        setup: [[process.execPath, "-e", "process.exit(2)"]],
      }),
      {
        outputDir,
        signal: controller.signal,
        // The setup command has failed, and the run is ending.
        log: (line) => {
          if (line === "stopped the app") controller.abort();
        },
      },
    );
    expect(result.blocked).toEqual({
      reason: "setup_failed",
      message: "Setup command 1 failed (exit code 2). The run was stopped.",
    });
    // The CLI exits 3 for a stopped result, whatever its reason.
    expect(result.stopped).toBe(true);
  });

  it("leaves a result that no signal stopped unmarked", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [cartScenario],
        setup: [[process.execPath, "-e", "process.exit(2)"]],
      }),
      { outputDir, signal: new AbortController().signal },
    );
    expect(result.blocked?.reason).toBe("setup_failed");
    expect(result.stopped).toBeUndefined();
  });

  it("blocks with time_limit when the run's time runs out during setup", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [cartScenario],
        setup: [SLOW_SETUP],
        limits: { totalTimeoutMs: 5000 },
      }),
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("time_limit");
    expect(result.scenarios[0]).toMatchObject({ verdict: "blocked", reason: "time_limit" });
  }, 20_000);

  it("blocks with time_limit, not app_not_ready, when the run's time runs out during the ready wait", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "never-ready",
        port,
        scenarios: [cartScenario],
        readyTimeoutMs: 60_000,
        limits: { totalTimeoutMs: 5000 },
      }),
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("time_limit");
    expect(result.blocked?.message).toMatch(/time limit was reached while waiting for the app/);
  }, 20_000);

  it("gives up on an app that sends its headers a byte at a time, by the ready timeout", async () => {
    const port = await freePort();
    const started = Date.now();
    const result = await runVerify(
      inputFor({ fixture: "slow-headers", port, scenarios: [cartScenario], readyTimeoutMs: 1500 }),
      { outputDir },
    );
    expect(result.blocked?.reason).toBe("app_not_ready");
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);

  it("stops at once on abort while an app sends its headers a byte at a time", async () => {
    const port = await freePort();
    const controller = new AbortController();
    let abortedAt = 0;
    setTimeout(() => {
      abortedAt = Date.now();
      controller.abort();
    }, 1500);
    const result = await runVerify(
      inputFor({
        fixture: "slow-headers",
        port,
        scenarios: [cartScenario],
        readyTimeoutMs: 60_000,
      }),
      { outputDir, signal: controller.signal },
    );
    expect(result.blocked?.reason).toBe("aborted");
    // The app's group gets a SIGTERM and stops at once; the probe itself must not hold the run.
    expect(Date.now() - abortedAt).toBeLessThan(1000);
  }, 20_000);

  it("blocks a scenario with runner_error when the browser fails under it", async () => {
    const port = await freePort();
    const broken = {
      newContext: () => Promise.reject(new Error("the browser went away")),
      close: () => Promise.resolve(),
      on: () => undefined,
      off: () => undefined,
    } as unknown as Browser;
    const result = await runVerify(
      inputFor({ fixture: "working", port, scenarios: [cartScenario] }),
      { outputDir, launchBrowser: () => Promise.resolve(broken) },
    );
    expect(result.scenarios[0]).toMatchObject({ verdict: "blocked", reason: "runner_error" });
    expect(result.scenarios[0]!.message).toBe(
      "The browser couldn't run the scenario: the browser went away",
    );
  }, 20_000);
});

describe.skipIf(!browserAvailable)("page text and names, in headless Chromium", () => {
  it("redacts a screenshot's name, reports why text couldn't be read, and cuts huge console text first", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        // The screenshot's name is an env value.
        env: { SHOT: "cart-total" },
        scenarios: [
          cartScenario,
          {
            id: "two-paragraphs",
            title: "The total paragraph reads Total",
            steps: [
              { action: "navigate", url: "/" },
              // Two paragraphs match: a strict-mode violation, not a missing element.
              { action: "expect_text", target: { role: "paragraph" }, text: "Total" },
            ],
          },
          {
            id: "big-console",
            title: "A page that logs 8 MB still passes",
            steps: [
              { action: "navigate", url: "/big?mb=8" },
              { action: "expect_visible", target: { role: "heading", name: "Big page" } },
              { action: "expect_visible", target: { role: "heading", name: "Big page" } },
            ],
          },
        ],
      }),
      { outputDir },
    );
    const [cart, paragraphs, big] = result.scenarios;
    expect(cart!.verdict).toBe("pass");
    expect(cart!.screenshots).toEqual([
      {
        name: "[REDACTED]",
        path: join("screenshots", "01-08-redacted.png"),
        mayShowEnvValues: true,
      },
    ]);
    expect(cart!.steps[7]!.step).toEqual({ action: "screenshot", name: "[REDACTED]" });
    expect(existsSync(join(outputDir, "screenshots", "01-08-redacted.png"))).toBe(true);

    expect(paragraphs!.verdict).toBe("fail");
    expect(paragraphs!.steps[1]!.message).toBe(
      'the paragraph couldn\'t be read to check its text for "Total".',
    );
    expect(paragraphs!.steps[1]!.detail).toMatch(/strict mode violation/);

    expect(big!.verdict).toBe("pass");
    expect(big!.evidence.consoleErrors).toHaveLength(1);
    expect(big!.evidence.consoleErrors[0]!.text).toBe(`${"x".repeat(1000)}…`);
    expect(big!.durationMs).toBeLessThan(10_000);
  }, 60_000);
});

describe.skipIf(!browserAvailable)("the runner's own checks, in headless Chromium", () => {
  const lab = (query: string, steps: unknown[]) => ({
    id: "lab",
    title: "The lab page",
    steps: [{ action: "navigate", url: `/lab?${query}` }, ...steps],
  });

  it("blocks the step as runner_error when the browser closes during it", async () => {
    const port = await freePort();
    let launched: Browser | undefined;
    const launchBrowser = async () => {
      launched = await launchChromium();
      return launched;
    };
    // Closed while the wait_for step waits for a heading that never appears.
    const closing = setInterval(() => {
      if (launched?.contexts()[0]?.pages()[0]?.url().endsWith("/")) {
        clearInterval(closing);
        setTimeout(() => void launched!.close(), 500);
      }
    }, 50);
    try {
      const result = await runVerify(
        inputFor({ fixture: "working", port, scenarios: [waitingScenario] }),
        { outputDir, launchBrowser },
      );
      const [scenario] = result.scenarios;
      expect(scenario).toMatchObject({ verdict: "blocked", reason: "runner_error" });
      expect(scenario!.message).toMatch(
        /^Step 2 didn't finish: The (browser|browser or the page) closed during this step\.$/,
      );
      expect(scenario!.steps[1]).toMatchObject({ action: "wait_for", status: "blocked" });
    } finally {
      clearInterval(closing);
    }
  }, 30_000);

  it("waits for the app's port with ready.port", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({ fixture: "working", port, readyPort: true, scenarios: [cartScenario] }),
      { outputDir },
    );
    expect(result.status).toBe("completed");
    expect(result.scenarios[0]!.verdict).toBe("pass");
  }, 30_000);

  it("blocks the scenarios after the app exits as app_exited", async () => {
    const port = await freePort();
    const leaving = {
      id: "leave",
      title: "The app exits",
      steps: [
        { action: "navigate", url: "/exit" },
        { action: "wait_for", target: { text: "Leaving" }, state: "detached" },
      ],
    };
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [leaving, cartScenario, navigationScenario],
      }),
      { outputDir },
    );
    expect(result.scenarios[0]!.verdict).toBe("pass");
    for (const scenario of result.scenarios.slice(1)) {
      expect(scenario).toMatchObject({
        verdict: "blocked",
        reason: "app_exited",
        message: "The app exited during an earlier scenario (exit code 3).",
      });
    }
  }, 30_000);

  it("caps console errors and failed requests, counts what it dropped, and records page errors", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        limits: { maxConsoleErrors: 3, maxFailedRequests: 2 },
        scenarios: [
          lab("errors=5&fails=4&throw=1", [
            { action: "wait_for", target: { text: "Page end" } },
            { action: "expect_status", url: "/health", status: 200 },
          ]),
        ],
      }),
      { outputDir },
    );
    const { evidence } = result.scenarios[0]!;
    expect(result.scenarios[0]!.verdict).toBe("pass");
    // Five console errors, Chromium's own error for each of the four 404s, and one uncaught
    // error: three kept, seven dropped.
    expect(evidence.consoleErrors).toHaveLength(3);
    expect(evidence.dropped.consoleErrors).toBe(7);
    expect(evidence.failedRequests).toHaveLength(2);
    expect(evidence.dropped.failedRequests).toBe(2);
    expect(evidence.failedRequests[0]).toMatchObject({ method: "GET", status: 404 });
  }, 30_000);

  it("records an uncaught page error", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [
          lab("throw=1", [
            { action: "wait_for", target: { text: "Page end" } },
            { action: "expect_status", url: "/health", status: 200 },
          ]),
        ],
      }),
      { outputDir },
    );
    expect(result.scenarios[0]!.evidence.consoleErrors).toContainEqual({
      text: "Uncaught Error: lab exploded",
    });
  }, 30_000);

  it("runs expect_url by prefix, wait_for hidden and detached, press on a target, and a full-page screenshot", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [
          lab("from=test", [
            { action: "expect_url", url: "/lab", match: "prefix" },
            { action: "fill", target: { label: "Search" }, value: "antlers" },
            { action: "press", key: "Enter", target: { label: "Search" } },
            { action: "expect_text", target: { testId: "searched" }, text: "Searched: antlers" },
            { action: "click", target: { role: "button", name: "Hide banner" } },
            { action: "wait_for", target: { text: "Sale today" }, state: "hidden" },
            { action: "click", target: { role: "button", name: "Remove banner" } },
            { action: "wait_for", target: { text: "Sale today" }, state: "detached" },
            { action: "screenshot", name: "whole-lab", fullPage: true },
            { action: "screenshot", name: "lab-viewport" },
          ]),
        ],
      }),
      { outputDir },
    );
    const [scenario] = result.scenarios;
    expect(scenario!.steps.map((step) => step.status)).toEqual(Array(11).fill("pass"));
    const size = (name: string) => {
      const shot = scenario!.screenshots.find((s) => s.name === name)!;
      const png = readFileSync(join(outputDir, shot.path));
      return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    };
    // The page is over 3000 px tall; the viewport isn't.
    expect(size("whole-lab").height).toBeGreaterThan(3000);
    expect(size("lab-viewport").height).toBeLessThan(1000);
  }, 30_000);

  it("expect_url fails when only a prefix matches and the match is exact", async () => {
    const port = await freePort();
    const result = await runVerify(
      inputFor({
        fixture: "working",
        port,
        scenarios: [lab("from=test", [{ action: "expect_url", url: "/lab" }])],
      }),
      { outputDir },
    );
    expect(result.scenarios[0]!.verdict).toBe("fail");
  }, 30_000);

  it("removes only its own old screenshots from a folder that was already there, and writes new ones private", async () => {
    const reused = mkdtempSync(join(tmpdir(), "verify-runner-reused-"));
    try {
      const folder = join(reused, "screenshots");
      mkdirSync(folder, { mode: 0o755 });
      chmodSync(folder, 0o755);
      writeFileSync(join(folder, "01-01-old.png"), "stale", { mode: 0o644 });
      writeFileSync(join(folder, "01-08-cart-total.png"), "stale", { mode: 0o644 });
      writeFileSync(join(folder, "holiday.png"), "someone else's");
      writeFileSync(join(folder, "notes.txt"), "someone else's");
      const port = await freePort();
      const result = await runVerify(
        inputFor({ fixture: "working", port, scenarios: [cartScenario] }),
        { outputDir: reused },
      );
      expect(result.scenarios[0]!.verdict).toBe("pass");
      expect(readdirSync(folder).sort()).toEqual([
        "01-08-cart-total.png",
        "holiday.png",
        "notes.txt",
      ]);
      // The folder was there already: its mode is its owner's.
      expect(statSync(folder).mode & 0o777).toBe(0o755);
      expect(statSync(join(folder, "01-08-cart-total.png")).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(reused, { recursive: true, force: true });
    }
  }, 30_000);

  it("creates its screenshots folder private", async () => {
    const fresh = mkdtempSync(join(tmpdir(), "verify-runner-fresh-"));
    try {
      const port = await freePort();
      await runVerify(inputFor({ fixture: "working", port, scenarios: [cartScenario] }), {
        outputDir: fresh,
      });
      expect(statSync(join(fresh, "screenshots")).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  }, 30_000);
});

describe.skipIf(!browserAvailable)("a stop signal after the scenarios ended", () => {
  it("still blocks the run as aborted, and keeps the verdicts", async () => {
    const port = await freePort();
    const controller = new AbortController();
    const result = await runVerify(
      inputFor({ fixture: "working", port, scenarios: [cartScenario] }),
      {
        outputDir,
        signal: controller.signal,
        // The app has stopped and `finish` is about to read its output.
        log: (line) => {
          if (line === "stopped the app") controller.abort();
        },
      },
    );
    expect(result.status).toBe("blocked");
    expect(result.blocked).toEqual({ reason: "aborted", message: "The run was stopped." });
    expect(result.scenarios[0]!.verdict).toBe("pass");
    expect(result.stopped).toBe(true);
    // The signal came before the output was read, so the output is still shown.
    expect(result.appOutput.text).toMatch(/listening/);
  }, 30_000);
});
