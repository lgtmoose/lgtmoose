import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHROMIUM_LAUNCH_OPTIONS, launchChromium } from "./browser.js";
import type { VerifyResult } from "./result.js";
import { killAllProcessGroups } from "./process.js";
import { runVerify } from "./run.js";
import {
  FIXTURES,
  SLOW_SETUP,
  browserAvailable,
  cartScenario,
  descendants,
  freePort,
  inputFor,
  waitUntilGone,
  waitingScenario,
} from "./test-helpers.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const MAIN = join(PACKAGE_DIR, "src", "main.ts");

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "verify-runner-signals-"));
});
// Every runner this file starts, and every process group a run in it started, is stopped at the
// end, even when a test failed or timed out before its run finished. A fixture whose runner is
// gone exits by itself too (fixtures/lifetime.mjs).
const children = new Set<ChildProcess>();
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  killAllProcessGroups();
  rmSync(dir, { recursive: true, force: true });
});

/** Aborts once `when` resolves. */
function abortWhen(when: Promise<unknown>): AbortController {
  const controller = new AbortController();
  void when.then(() => controller.abort());
  return controller;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("aborting a run", () => {
  it("stops a setup command at once, and reports aborted", async () => {
    const port = await freePort();
    const controller = abortWhen(sleep(500));
    const started = Date.now();
    const result = await runVerify(
      inputFor({ fixture: "working", port, scenarios: [cartScenario], setup: [SLOW_SETUP] }),
      { outputDir: dir, signal: controller.signal },
    );
    expect(Date.now() - started).toBeLessThan(6000);
    expect(result.blocked).toEqual({ reason: "aborted", message: "The run was stopped." });
    expect(result.scenarios[0]).toMatchObject({ verdict: "blocked", reason: "aborted" });
  }, 20_000);

  it("stops the ready wait at once, and kills the app's group", async () => {
    const port = await freePort();
    const pidFile = join(dir, "abort-ready.pid");
    const controller = abortWhen(sleep(800));
    const started = Date.now();
    const result = await runVerify(
      inputFor({
        fixture: "never-ready",
        port,
        args: [pidFile],
        scenarios: [cartScenario],
        readyTimeoutMs: 30_000,
      }),
      { outputDir: dir, signal: controller.signal },
    );
    expect(Date.now() - started).toBeLessThan(8000);
    expect(result.blocked?.reason).toBe("aborted");
    expect(await waitUntilGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
  }, 20_000);

  it.skipIf(!browserAvailable)(
    "stops a running step, keeps what finished, and blocks the rest as aborted",
    async () => {
      const port = await freePort();
      const lines: string[] = [];
      const controller = new AbortController();
      const result = await runVerify(
        inputFor({
          fixture: "working",
          port,
          scenarios: [cartScenario, waitingScenario, cartScenario2()],
          limits: { stepTimeoutMs: 60_000 },
        }),
        {
          outputDir: dir,
          signal: controller.signal,
          log: (line) => {
            lines.push(line);
            if (line === "scenario never-there") setTimeout(() => controller.abort(), 1000);
          },
        },
      );
      expect(result.blocked?.reason).toBe("aborted");
      const [done, stopped, never] = result.scenarios;
      expect(done!.verdict).toBe("pass");
      expect(stopped).toMatchObject({ verdict: "blocked", reason: "aborted" });
      expect(stopped!.steps.map((step) => step.status)).toEqual(["pass", "blocked"]);
      expect(never).toMatchObject({ verdict: "blocked", reason: "aborted" });
    },
    60_000,
  );
});

function cartScenario2() {
  return { ...cartScenario, id: "cart-again" };
}

describe.skipIf(!browserAvailable)("Chromium's environment", () => {
  it("is launched with an empty env and without Playwright's signal handlers", async () => {
    expect(CHROMIUM_LAUNCH_OPTIONS).toMatchObject({
      env: {},
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    process.env.VERIFY_RUNNER_BROWSER_CANARY = "browser-canary-value";
    const browser = await launchChromium();
    try {
      const chromes = descendants(process.pid).filter((pid) => {
        try {
          return /chrom/i.test(readFileSync(`/proc/${pid}/cmdline`, "utf8"));
        } catch {
          return false;
        }
      });
      expect(chromes.length).toBeGreaterThan(0);
      for (const pid of chromes) {
        let environ: string;
        try {
          environ = readFileSync(`/proc/${pid}/environ`, "utf8");
        } catch {
          continue;
        }
        expect(environ).not.toContain("browser-canary-value");
        expect(environ).not.toMatch(/(^|\0)(HTTPS?_PROXY|https?_proxy)=/);
      }
    } finally {
      delete process.env.VERIFY_RUNNER_BROWSER_CANARY;
      await browser.close();
    }
  }, 30_000);
});

interface MainRun {
  code: number | null;
  stderr: string;
  result?: VerifyResult;
}

/** Runs the runner's CLI on an input, sending `signal` once `sendOn` appears on its stderr. */
async function runMain(
  input: unknown,
  options: { signal?: NodeJS.Signals; sendOn?: string; delayMs?: number; args?: string[] } = {},
): Promise<MainRun> {
  const inputPath = join(dir, `input-${Math.random().toString(36).slice(2)}.json`);
  const resultPath = join(dir, `result-${Math.random().toString(36).slice(2)}.json`);
  if (input !== undefined) writeFileSync(inputPath, JSON.stringify(input));
  const child = spawn(
    process.execPath,
    ["--import", "tsx", MAIN, ...(options.args ?? [inputPath, resultPath])],
    { cwd: PACKAGE_DIR, stdio: ["ignore", "ignore", "pipe"] },
  );
  children.add(child);
  child.once("exit", () => children.delete(child));
  let stderr = "";
  let sent = false;
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    if (options.signal && !sent && options.sendOn && stderr.includes(options.sendOn)) {
      sent = true;
      setTimeout(() => child.kill(options.signal), options.delayMs ?? 300);
    }
  });
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  const result = existsSync(resultPath)
    ? (JSON.parse(readFileSync(resultPath, "utf8")) as VerifyResult)
    : undefined;
  return { code, stderr, ...(result ? { result } : {}) };
}

describe("the CLI", () => {
  it("exits 1 with no result on bad usage", async () => {
    const run = await runMain(undefined, { args: ["only-one-arg"] });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/usage/);
  }, 30_000);

  it("writes a blocked result and exits 2 when the input file is missing", async () => {
    const run = await runMain(undefined);
    expect(run.code).toBe(2);
    expect(run.result?.blocked?.reason).toBe("input_invalid");
  }, 30_000);

  it("refuses an input file over 4 MiB, and writes the result private over a leftover temporary file", async () => {
    const inputPath = join(dir, "huge-input.json");
    const resultPath = join(dir, "huge-result.json");
    writeFileSync(inputPath, JSON.stringify({ version: 1, padding: "x".repeat(5 * 1024 * 1024) }));
    writeFileSync(`${resultPath}.tmp`, "left over", { mode: 0o644 });
    const run = await runMain(undefined, { args: [inputPath, resultPath] });
    expect(run.code).toBe(2);
    const result = JSON.parse(readFileSync(resultPath, "utf8")) as VerifyResult;
    expect(result.blocked?.reason).toBe("input_invalid");
    expect(statSync(resultPath).mode & 0o777).toBe(0o600);
  }, 30_000);

  it("writes a result and exits 0 when the run completes, whatever its verdicts", async () => {
    const port = await freePort();
    const run = await runMain(
      inputFor({ fixture: "never-ready", port, scenarios: [cartScenario], readyTimeoutMs: 500 }),
    );
    expect(run.code).toBe(0);
    expect(run.result?.blocked?.reason).toBe("app_not_ready");
  }, 30_000);

  it("on SIGINT during setup, stops at once, writes an aborted result and exits 3", async () => {
    const port = await freePort();
    const started = Date.now();
    const run = await runMain(
      inputFor({ fixture: "working", port, scenarios: [cartScenario], setup: [SLOW_SETUP] }),
      { signal: "SIGINT", sendOn: "setup 1/1" },
    );
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(run.code).toBe(3);
    expect(run.result?.blocked?.reason).toBe("aborted");
  }, 30_000);

  it("on SIGTERM during the ready wait, kills the app's group, writes the result and exits 3", async () => {
    const port = await freePort();
    const pidFile = join(dir, "main-ready.pid");
    const run = await runMain(
      inputFor({
        fixture: "never-ready",
        port,
        args: [pidFile],
        scenarios: [cartScenario],
        readyTimeoutMs: 60_000,
      }),
      { signal: "SIGTERM", sendOn: "starting the app", delayMs: 800 },
    );
    expect(run.code).toBe(3);
    expect(run.result?.scenarios[0]).toMatchObject({ verdict: "blocked", reason: "aborted" });
    expect(await waitUntilGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
  }, 30_000);

  it.skipIf(!browserAvailable)(
    "on SIGHUP during a step, blocks the scenario as aborted, not failed, and exits 3",
    async () => {
      const port = await freePort();
      const run = await runMain(
        inputFor({
          fixture: "working",
          port,
          scenarios: [waitingScenario],
          limits: { stepTimeoutMs: 60_000 },
        }),
        { signal: "SIGHUP", sendOn: "scenario never-there", delayMs: 1500 },
      );
      expect(run.code).toBe(3);
      expect(run.result?.scenarios[0]).toMatchObject({ verdict: "blocked", reason: "aborted" });
      expect(run.result?.summary.fail).toBe(0);
    },
    60_000,
  );
});

describe("a runner that dies without an exit handler", () => {
  it("still has the app's process group killed", async () => {
    const runner = spawn(process.execPath, ["--import", "tsx", join(FIXTURES, "dies-hard.mjs")], {
      cwd: PACKAGE_DIR,
      stdio: ["ignore", "pipe", "ignore"],
    });
    children.add(runner);
    let stdout = "";
    runner.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    const signal = await new Promise((resolve) => runner.once("exit", (_, s) => resolve(s)));
    expect(signal).toBe("SIGKILL");
    const pid = Number(stdout.trim());
    expect(pid).toBeGreaterThan(0);
    expect(await waitUntilGone(pid)).toBe(true);
  }, 30_000);
});

describe("fixtures", () => {
  it("exit by themselves once the process that started them is gone", async () => {
    const port = await freePort();
    // A parent that starts the slow-headers fixture in its own group, says its pid, and exits
    // without stopping it, as a test runner killed mid-test would.
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
         const child = spawn(process.execPath, ["server.mjs", "${port}"], {
           cwd: ${JSON.stringify(join(FIXTURES, "slow-headers"))},
           detached: true,
           stdio: "ignore",
         });
         console.log(child.pid);
         setTimeout(() => process.exit(0), 500);`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    children.add(parent);
    let out = "";
    parent.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await new Promise((resolve) => parent.once("exit", resolve));
    const fixture = Number(out.trim());
    expect(fixture).toBeGreaterThan(0);
    try {
      expect(await waitUntilGone(fixture)).toBe(true);
    } finally {
      // Never leave it behind, even if the check failed.
      try {
        process.kill(fixture, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }, 20_000);
});
