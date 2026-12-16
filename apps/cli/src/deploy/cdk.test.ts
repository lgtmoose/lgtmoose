import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, type TestContext } from "vitest";
import { createCdk, deployArgs, destroyArgs, prepareChangeSetArgs } from "./cdk.js";

describe("cdk arguments", () => {
  it("deploys everything, writing outputs, asking only about broadened access", () => {
    expect(deployArgs({ stacks: "all", askToApprove: true }, "/tmp/o.json")).toEqual([
      "deploy",
      "--all",
      "--require-approval",
      "broadening",
      "--outputs-file",
      "/tmp/o.json",
    ]);
  });

  it("deploys one stack alone with context flags", () => {
    expect(
      deployArgs(
        {
          stacks: ["Lgtmoose-Data"],
          exclusively: true,
          askToApprove: false,
          context: { a: "true" },
        },
        "/o",
      ),
    ).toEqual([
      "deploy",
      "Lgtmoose-Data",
      "--exclusively",
      "--require-approval",
      "never",
      "--outputs-file",
      "/o",
      "-c",
      "a=true",
    ]);
  });

  it("prepares a change set for one stack without executing it (NIC-1772)", () => {
    expect(prepareChangeSetArgs({ stack: "Lgtmoose-Coworker", changeSetName: "check-1" })).toEqual([
      "deploy",
      "Lgtmoose-Coworker",
      "--exclusively",
      "--method",
      "prepare-change-set",
      "--change-set-name",
      "check-1",
      "--require-approval",
      "never",
    ]);
  });

  it("destroys every stack without the CDK's own prompt", () => {
    expect(destroyArgs({ a: "true" })).toEqual(["destroy", "--all", "--force", "-c", "a=true"]);
  });
});

describe("createCdk", () => {
  /** A CDK install to point at, removed when the test that made it finishes. */
  function fakeCdkDir(test: Pick<TestContext, "onTestFinished">) {
    const dir = mkdtempSync(join(tmpdir(), "cdk-test-"));
    test.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "node_modules/aws-cdk/bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules/aws-cdk/bin/cdk"), "");
    return dir;
  }

  function fakeSpawn(exitCode: number, onRun?: (args: string[]) => void) {
    return vi.fn((_cmd: string, args: readonly string[]) => {
      onRun?.([...args]);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", exitCode, null));
      return child;
    });
  }

  it("runs the CDK with the config and region, and returns the outputs", async (test) => {
    const cdkDir = fakeCdkDir(test);
    const spawn = fakeSpawn(0, (args) => {
      const file = args[args.indexOf("--outputs-file") + 1] ?? "";
      writeFileSync(file, JSON.stringify({ "Lgtmoose-Api": { GithubWebhookUrl: "https://x" } }));
    });
    const cdk = createCdk({
      configPath: "/repo/lgtmoose.config.ts",
      region: "eu-west-2",
      cdkDir,
      spawn: spawn as never,
    });
    await expect(cdk.deploy({ stacks: "all", askToApprove: true })).resolves.toEqual({
      "Lgtmoose-Api": { GithubWebhookUrl: "https://x" },
    });
    const [command, args, options] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      { cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(command).toBe(process.execPath);
    expect(args[0]).toBe(join(cdkDir, "node_modules/aws-cdk/bin/cdk"));
    expect(options.cwd).toBe(cdkDir);
    expect(options.env.LGTMOOSE_CONFIG).toBe("/repo/lgtmoose.config.ts");
    expect(options.env.AWS_REGION).toBe("eu-west-2");
  });

  it("bootstraps the named environment, so the CDK doesn't synthesize the app", async (test) => {
    const spawn = fakeSpawn(0);
    const cdk = createCdk({
      configPath: "/c",
      region: "eu-west-2",
      cdkDir: fakeCdkDir(test),
      spawn: spawn as never,
    });
    await cdk.bootstrap("123456789012");
    const [, args, spawnOptions] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      { cwd: string },
    ];
    expect(args.slice(1)).toEqual(["bootstrap", "aws://123456789012/eu-west-2"]);
    // Outside infra/cdk: with cdk.json in reach, the CDK synthesizes the app anyway.
    expect(spawnOptions.cwd).toBe(tmpdir());
  });

  it("fails when the CDK exits non-zero", async (test) => {
    const cdk = createCdk({
      configPath: "/c",
      region: "us-east-1",
      cdkDir: fakeCdkDir(test),
      spawn: fakeSpawn(1) as never,
    });
    await expect(cdk.bootstrap("1")).rejects.toThrow("cdk bootstrap failed (exit code 1)");
  });

  it("says to install dependencies when the CDK CLI is missing", async () => {
    const cdk = createCdk({ configPath: "/c", region: "us-east-1", cdkDir: tmpdir() });
    await expect(cdk.destroyAll()).rejects.toThrow("Run pnpm install");
  });
});
