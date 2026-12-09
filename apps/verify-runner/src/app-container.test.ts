import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_FILES, containerApp, startScript } from "./app-container.js";
import { RunnerInputSchema } from "./input.js";
import { runVerify } from "./run.js";
import { freePort, inputFor } from "./test-helpers.js";

let dir: string;
let outputDir: string;
let app: ChildProcess | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "verify-app-"));
  outputDir = await mkdtemp(join(tmpdir(), "verify-app-out-"));
});
afterEach(async () => {
  if (app?.pid !== undefined) {
    try {
      process.kill(-app.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  app = undefined;
  await rm(dir, { recursive: true, force: true });
  await rm(outputDir, { recursive: true, force: true });
});

const scenario = {
  id: "home",
  title: "The home page loads",
  steps: [{ action: "navigate", url: "/" }],
};

/** As the app container's command (VERIFY_APP_COMMAND in infra/cdk) runs it, in `dir`. */
function runAppContainer(input: unknown) {
  const parsed = RunnerInputSchema.parse(input);
  return writeFile(join(dir, APP_FILES.script), startScript(parsed)).then(() => {
    app = spawn(
      "/bin/sh",
      ["-c", `/bin/sh ${APP_FILES.script} > ${APP_FILES.log} 2>&1; echo $? > ${APP_FILES.exit}`],
      { cwd: dir, detached: true, stdio: "ignore" },
    );
  });
}

describe("startScript", () => {
  it("runs each setup command, then execs the start command, in the app's directory", () => {
    const input = RunnerInputSchema.parse({
      ...inputFor({ fixture: "working", port: 3000, scenarios: [] }),
      app: {
        cwd: "web",
        setup: ["pnpm install", ["make", "it's built"]],
        start: "pnpm dev --port 3000",
        baseUrl: "http://127.0.0.1:3000",
      },
      env: { API_KEY: "it's a 'key' $HOME" },
    });
    expect(startScript(input).split("\n")).toEqual([
      "set -e",
      `cd '${input.checkoutDir}/web'`,
      `export API_KEY='it'\\''s a '\\''key'\\'' $HOME'`,
      "/bin/sh -c 'pnpm install'",
      `'make' 'it'\\''s built'`,
      "exec /bin/sh -c 'pnpm dev --port 3000'",
      "",
    ]);
  });
});

describe("the run with the app in its own container", () => {
  it("doesn't start the app: it waits for the container's app to be ready, and reads its log", async () => {
    const port = await freePort();
    const input = inputFor({
      fixture: "working",
      port,
      scenarios: [scenario],
      setup: [["/bin/sh", "-c", "echo setting up"]],
      readyPort: true,
    });
    await runAppContainer(input);
    const result = await runVerify(input, {
      outputDir,
      appContainer: containerApp(dir, 20),
      // Past the ready wait: no browser is needed to show the app was watched, not started.
      launchBrowser: () => Promise.reject(new Error("no browser here")),
    });
    expect(result.blocked?.reason).toBe("browser_unavailable");
    expect(result.timing.readyMs).toBeGreaterThanOrEqual(0);
    expect(result.appOutput.text).toContain("setting up");
  }, 20_000);

  it("blocks as app_exited when the container's script ends before the app is ready", async () => {
    const port = await freePort();
    const input = inputFor({
      fixture: "working",
      port,
      scenarios: [scenario],
      setup: [["/bin/sh", "-c", "echo install failed; exit 3"]],
    });
    await runAppContainer(input);
    const result = await runVerify(input, { outputDir, appContainer: containerApp(dir, 20) });
    expect(result.blocked).toEqual({
      reason: "app_exited",
      message: "The app exited before it was ready (exit code 3).",
    });
    expect(result.appOutput.text).toContain("install failed");
  }, 20_000);

  it("waits for an exit status that's still being written", async () => {
    const watched = containerApp(dir, 10).attach({ write: () => undefined } as never);
    await writeFile(join(dir, APP_FILES.exit), "1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(watched.exitInfo()).toBeUndefined();
    await writeFile(join(dir, APP_FILES.exit), "1\n");
    await expect(watched.exited).resolves.toEqual({ code: 1, signal: null });
    await watched.stop();
  });
});
