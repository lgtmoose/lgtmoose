import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { grantKeyFrom } from "../grants/index.js";
import {
  createRoutineWebhooks,
  handleRoutineWebhook,
  MAX_WEBHOOK_BODY_CHARS,
  routineOfWebhookPath,
  routineWebhookPath,
  WEBHOOK_WINDOW_MS,
  type RoutineWebhookDeps,
} from "./webhook.js";

const start = new Date("2027-01-04T09:00:00.000Z");
const key = grantKeyFrom("g".repeat(64));
const grantKey = async () => key;
const BODY = '{"text":"a private payload"}';

/** Routines 1 and 2 of workspace T1, with the store's own rules, and what was made due. */
function setup() {
  const rows = new Map(
    [1, 2].map((id) => [
      id,
      {
        sealed: undefined as Buffer | undefined,
        readsBody: false,
        signedAt: 0,
        startedAt: undefined as number | undefined,
        paused: false,
      },
    ]),
  );
  const state = { now: start, killed: false, started: [] as number[], seen: [] as unknown[] };
  const store = {
    async setWebhook(
      _platform: string,
      workspaceId: string,
      id: number,
      sealed?: Buffer,
      readsBody = false,
    ) {
      const row = workspaceId === "T1" ? rows.get(id) : undefined;
      if (row === undefined) return false;
      row.sealed = sealed;
      row.readsBody = readsBody;
      row.signedAt = 0;
      return true;
    },
    async webhook(id: number) {
      const row = rows.get(id);
      return row?.sealed && { sealed: row.sealed, readsBody: row.readsBody };
    },
    async takeWebhook(...args: Parameters<RoutineWebhookDeps["store"]["takeWebhook"]>) {
      state.seen.push(args);
      const [id, , { signedAt, now, since, start: starts }] = args;
      const row = rows.get(id);
      if (row === undefined || row.signedAt >= signedAt.getTime()) return false;
      row.signedAt = signedAt.getTime();
      if (!starts || row.paused) return false;
      if (row.startedAt !== undefined && row.startedAt > since.getTime()) return false;
      row.startedAt = now.getTime();
      state.started.push(id);
      return true;
    },
  };
  const webhooks = createRoutineWebhooks(store, grantKey, "https://chat.example.com");
  const deps: RoutineWebhookDeps = {
    store,
    grantKey,
    paused: async () => state.killed,
    now: () => state.now,
  };
  return { rows, state, webhooks, deps };
}

function signed(secret: string, at: Date, body = BODY) {
  const timestamp = String(Math.floor(at.getTime() / 1000));
  const digest = createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex");
  return { timestamp, signature: `v0=${digest}`, rawBody: body };
}

const later = (ms: number) => new Date(start.getTime() + ms);

afterEach(() => vi.restoreAllMocks());

describe("routine webhooks (NIC-1973)", () => {
  async function turnedOn(readsBody = false) {
    const all = setup();
    const made = await all.webhooks.turnOn("slack", "T1", 1, readsBody);
    if (made === undefined) throw new Error("no webhook made");
    return { ...all, ...made };
  }

  it("starts the routine for a signed request, and never stores or logs its body", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { state, deps, url, secret } = await turnedOn();
    expect(url).toBe("https://chat.example.com/routines/1/webhook");
    expect(await handleRoutineWebhook(1, signed(secret, start), deps)).toEqual({
      status: 202,
      body: "started",
    });
    expect(state.started).toEqual([1]);
    const kept = JSON.stringify([state.seen, log.mock.calls]);
    expect(kept).not.toContain("private payload");
    expect(kept).not.toContain(secret);
  });

  it("logs why a signed request was refused, once a minute, with nothing from it (NIC-2517)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { rows, state, deps, secret } = await turnedOn();
    // A day of its own: the limit is the process's, and other tests refuse requests too.
    const at = (seconds: number) => later(86_400_000 + seconds * 1000);
    const send = async (id: number, seconds: number, request: ReturnType<typeof signed>) => {
      state.now = at(seconds);
      expect(await handleRoutineWebhook(id, request, deps)).toEqual({ status: 401, body: "" });
    };
    await send(1, 0, { ...signed("old secret", at(0)), signature: "" });
    expect(warn).not.toHaveBeenCalled();
    await send(1, 0, signed("old secret", at(0)));
    await send(1, 59, signed("old secret", at(59)));
    await send(1, 59, signed(secret, at(-600)));
    await send(8, 59, signed(secret, at(59)));
    await send(9, 60, signed(secret, at(60)));
    rows.get(1)!.sealed = Buffer.from("sealed with another key");
    await send(1, 60, signed(secret, at(60)));
    const line = "coworker: refused a request to a routine's webhook";
    expect(warn.mock.calls).toEqual([
      [line, { routine: 1, reason: "bad-signature" }],
      [line, { routine: 1, reason: "stale" }],
      [line, { routine: 8, reason: "no-webhook" }],
      [line, { routine: 1, reason: "unreadable-secret" }],
    ]);
  });

  it("starts at most one run in a window, however many requests arrive", async () => {
    const { state, deps, secret } = await turnedOn();
    for (let second = 0; second < 20; second += 1) {
      state.now = later(second * 1000);
      expect((await handleRoutineWebhook(1, signed(secret, state.now), deps)).status).toBe(202);
    }
    expect(state.started).toEqual([1]);
    state.now = later(WEBHOOK_WINDOW_MS);
    await handleRoutineWebhook(1, signed(secret, state.now), deps);
    expect(state.started).toEqual([1, 1]);
  });

  it("starts nothing for a request sent again, even one that started nothing the first time", async () => {
    const { state, deps, secret } = await turnedOn();
    await handleRoutineWebhook(1, signed(secret, start), deps);
    state.now = later(60_000);
    const ignored = signed(secret, later(WEBHOOK_WINDOW_MS));
    await handleRoutineWebhook(1, ignored, deps);
    state.now = later(WEBHOOK_WINDOW_MS + 60_000);
    expect(await handleRoutineWebhook(1, ignored, deps)).toEqual({
      status: 202,
      body: "not started",
    });
    expect(state.started).toEqual([1]);
  });

  it("refuses a wrong, missing or late signature, another routine's secret and a routine with no webhook alike", async () => {
    const { state, deps, webhooks, secret } = await turnedOn();
    const other = await webhooks.turnOn("slack", "T1", 2, false);
    const good = signed(secret, start);
    const refused = { status: 401, body: "" };
    for (const request of [
      signed("another secret", start),
      signed(other?.secret ?? "", start),
      { ...good, rawBody: `${BODY} ` },
      { ...good, signature: undefined },
      { ...good, timestamp: undefined },
      signed(secret, later(-301_000)),
      signed(secret, later(301_000)),
    ]) {
      expect(await handleRoutineWebhook(1, request, deps)).toEqual(refused);
    }
    expect(await handleRoutineWebhook(9, good, deps)).toEqual(refused);
    await webhooks.turnOff("slack", "T1", 1);
    expect(await handleRoutineWebhook(1, good, deps)).toEqual(refused);
    expect(state.seen).toEqual([]);
  });

  it("starts nothing while the kill switch is on or the routine is paused, nor for that request later", async () => {
    const { rows, state, deps, secret } = await turnedOn();
    state.killed = true;
    const request = signed(secret, start);
    expect((await handleRoutineWebhook(1, request, deps)).body).toBe("not started");
    state.killed = false;
    expect((await handleRoutineWebhook(1, request, deps)).body).toBe("not started");
    const row = rows.get(1);
    if (row !== undefined) row.paused = true;
    state.now = later(1000);
    expect((await handleRoutineWebhook(1, signed(secret, state.now), deps)).body).toBe(
      "not started",
    );
    expect(state.started).toEqual([]);
  });

  it("counts a request sent again after the kill switch couldn't be read", async () => {
    const { state, deps, secret } = await turnedOn();
    const request = signed(secret, start);
    const failing = {
      ...deps,
      paused: async () => {
        throw new Error("connection terminated");
      },
    };
    await expect(handleRoutineWebhook(1, request, failing)).rejects.toThrow("connection");
    expect((await handleRoutineWebhook(1, request, deps)).body).toBe("started");
    expect(state.started).toEqual([1]);
  });

  it("stores the secret only sealed, for its own routine, and a new one replaces it", async () => {
    const { rows, state, deps, webhooks, secret } = await turnedOn();
    const sealed = rows.get(1)?.sealed;
    expect(sealed?.includes(Buffer.from(secret))).toBe(false);
    // Another routine's row holding this sealed secret doesn't open.
    const second = rows.get(2);
    if (second !== undefined) second.sealed = sealed;
    expect((await handleRoutineWebhook(2, signed(secret, start), deps)).status).toBe(401);
    const next = await webhooks.turnOn("slack", "T1", 1, false);
    expect(next?.secret).not.toBe(secret);
    expect((await handleRoutineWebhook(1, signed(secret, start), deps)).status).toBe(401);
    await handleRoutineWebhook(1, signed(next?.secret ?? "", start), deps);
    expect(state.started).toEqual([1]);
  });

  it("makes no webhook for another workspace's routine", async () => {
    const { rows, webhooks } = setup();
    expect(await webhooks.turnOn("slack", "T-other", 1, false)).toBeUndefined();
    expect(await webhooks.turnOff("slack", "T-other", 1)).toBe(false);
    expect(rows.get(1)?.sealed).toBeUndefined();
  });

  it("reads a routine's number only from a webhook path", () => {
    expect(routineOfWebhookPath(routineWebhookPath(12))).toBe(12);
    for (const path of ["/routines/x/webhook", "/routines//webhook", "/routines/1/webhook/"]) {
      expect(routineOfWebhookPath(path)).toBeUndefined();
    }
  });

  it("keeps the body for the run only when an admin turned that on, and never logs it (NIC-1980)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { state, deps, secret } = await turnedOn(true);
    const kept = () => (state.seen.at(-1) as [number, Buffer, { body?: string }])[2].body;
    await handleRoutineWebhook(1, signed(secret, start), deps);
    expect(kept()).toBe(BODY);
    // Postgres can't store a NUL character, so it is replaced.
    await handleRoutineWebhook(1, signed(secret, later(1000), "a\0b"), deps);
    expect(kept()).toBe("a\uFFFDb");
    await handleRoutineWebhook(1, signed(secret, later(2000), ""), deps);
    expect(kept()).toBeUndefined();
    expect(JSON.stringify(log.mock.calls)).not.toContain("private payload");
  });

  it("refuses a signed body over the limit without recording it, only when it would be read (NIC-1980)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const long = "x".repeat(MAX_WEBHOOK_BODY_CHARS + 1);
    const reads = await turnedOn(true);
    const post = (all: typeof reads, secret: string, body: string) =>
      handleRoutineWebhook(1, signed(secret, start, body), all.deps);
    expect(await post(reads, "wrong", long)).toMatchObject({ status: 401 });
    expect(await post(reads, reads.secret, long)).toMatchObject({ status: 413 });
    expect(reads.state.seen).toEqual([]);
    expect(await post(reads, reads.secret, long.slice(1))).toMatchObject({ status: 202 });
    const ignores = await turnedOn();
    expect(await post(ignores, ignores.secret, long)).toMatchObject({ status: 202 });
  });
});
