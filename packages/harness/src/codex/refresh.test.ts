import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_CHECK_MS, MAX_AUTH_BYTES, RefreshedAuth } from "./refresh.js";

const signIn = (n: string) =>
  JSON.stringify({
    tokens: { access_token: `at-${n}-0123456789`, refresh_token: `rt-${n}-0123456789` },
  });
const FIRST = signIn("first");
const SECOND = signIn("second");
const THIRD = signIn("third");

let dir: string;
let path: string;
let secrets: string[];
let started: RefreshedAuth[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lgtmoose-refresh-"));
  path = join(dir, "auth.json");
  await writeFile(path, FIRST);
  secrets = [];
  started = [];
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});

afterEach(async () => {
  await Promise.all(started.map((auth) => auth.finish().catch(() => undefined)));
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function start(handBack: (json: string) => Promise<void> | void) {
  const auth = new RefreshedAuth(path, FIRST, secrets, handBack);
  const read = vi.spyOn(auth, "read");
  auth.start();
  started.push(auth);
  /** Lets `seconds` checks come due, one by one, and the reads they start end. */
  const pass = async (seconds: number) => {
    for (let i = 0; i < seconds; i += 1) {
      vi.advanceTimersByTime(AUTH_CHECK_MS);
      await settle();
    }
  };
  let settled = 0;
  /** Waits for every read started so far, and for what follows it. */
  const settle = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    // Only the reads no earlier call waited for: waiting for all of them again each time takes
    // seconds over an hour of checks.
    const reads = read.mock.results.slice(settled);
    settled += reads.length;
    await Promise.all(reads.map((result) => result.value as Promise<unknown>));
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { auth, read, pass, settle };
}

describe("RefreshedAuth", () => {
  it("hands a refresh back during the run, once", async () => {
    const handed: string[] = [];
    const { auth, pass } = start((json) => void handed.push(json));
    await pass(3);
    expect(handed).toEqual([]);
    await writeFile(path, SECOND);
    await pass(1);
    expect(handed).toEqual([SECOND]);
    await pass(10);
    await auth.finish();
    expect(handed).toEqual([SECOND]);
  });

  it("adds the tokens of every refresh it sees to the run's secrets", async () => {
    const { pass } = start(() => undefined);
    await writeFile(path, SECOND);
    await pass(1);
    await writeFile(path, THIRD);
    await pass(1);
    expect(secrets).toEqual([
      "at-second-0123456789",
      "rt-second-0123456789",
      "at-third-0123456789",
      "rt-third-0123456789",
    ]);
  });

  it("never hands back a file Codex is still writing, or the sign-in the run started with", async () => {
    const handed: string[] = [];
    const { auth, pass } = start((json) => void handed.push(json));
    for (const partial of ["", SECOND.slice(0, 40)]) {
      await writeFile(path, partial);
      await pass(1);
    }
    expect(handed).toEqual([]);
    await writeFile(path, SECOND);
    await pass(1);
    // Put back by something else: the refresh handed back stays the newest.
    await writeFile(path, FIRST);
    await pass(5);
    await auth.finish();
    expect(handed).toEqual([SECOND]);
  });

  it("hands back one at a time, and the end of the run waits for the one in flight", async () => {
    const events: string[] = [];
    let land = (): void => undefined;
    const { auth, pass, settle } = start(async (json) => {
      events.push(`start ${json === SECOND ? "second" : "third"}`);
      if (json === SECOND) await new Promise<void>((resolve) => (land = resolve));
      events.push(`end ${json === SECOND ? "second" : "third"}`);
    });
    await writeFile(path, SECOND);
    await pass(1);
    await writeFile(path, THIRD);
    await pass(5);
    const finished = auth.finish().then(() => events.push("finished"));
    await settle();
    expect(events).toEqual(["start second"]);
    land();
    await finished;
    expect(events).toEqual(["start second", "end second", "start third", "end third", "finished"]);
  });

  it("waits longer after each failure, then tries once more at the end and reports it", async () => {
    let tries = 0;
    const { auth, pass } = start(() => {
      tries += 1;
      throw new Error("PUT failed");
    });
    await writeFile(path, SECOND);
    await pass(60 * 60);
    // After 0, 1, 3, 7, … seconds: 12 in an hour, not 3600.
    expect(tries).toBe(12);
    await expect(auth.finish()).rejects.toThrow("PUT failed");
    expect(tries).toBe(13);
  });

  it("tries a failed hand-back again during the run", async () => {
    const handed: string[] = [];
    let tries = 0;
    const { auth, pass } = start((json) => {
      tries += 1;
      if (tries === 1) throw new Error("PUT failed");
      handed.push(json);
    });
    await writeFile(path, SECOND);
    await pass(2);
    expect(handed).toEqual([SECOND]);
    await auth.finish();
    expect(tries).toBe(2);
  });

  it("stops looking once the run ends, also when the last hand-back fails", async () => {
    const { auth, read } = start(() => {
      throw new Error("PUT failed");
    });
    expect(vi.getTimerCount()).toBe(1);
    await writeFile(path, SECOND);
    await expect(auth.finish()).rejects.toThrow("PUT failed");
    expect(vi.getTimerCount()).toBe(0);
    const reads = read.mock.calls.length;
    vi.advanceTimersByTime(60 * AUTH_CHECK_MS);
    expect(read.mock.calls.length).toBe(reads);
  });

  it.each([
    ["missing", async () => undefined],
    [
      "a link",
      async () => {
        await writeFile(join(dir, "other.json"), SECOND);
        await symlink(join(dir, "other.json"), path);
      },
    ],
    ["a directory", () => mkdir(path)],
    ["a pipe", async () => void execFileSync("mkfifo", [path])],
    ["too large", () => writeFile(path, SECOND + " ".repeat(MAX_AUTH_BYTES))],
  ])("hands nothing back when auth.json is %s", async (_what, replace) => {
    const handed: string[] = [];
    const { auth, pass } = start((json) => void handed.push(json));
    await rm(path);
    await replace();
    await pass(2);
    await auth.finish();
    expect(handed).toEqual([]);
    expect(secrets).toEqual([]);
  });
});
