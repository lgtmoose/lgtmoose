import { randomBytes } from "node:crypto";

import { logRefusal, verifySlackRequest, type SignedRequest } from "../chat/slack/verify.js";
import { openValue, sealValue } from "../grants/index.js";
import type { NewRoutine, RoutineStore } from "./store.js";

/** A routine's webhook path (NIC-1973), with its number. */
const WEBHOOK_PATH = /^\/routines\/(\d{1,15})\/webhook$/;

/**
 * After a webhook starts a routine, how long its webhook starts nothing more, so a burst of
 * requests makes one run.
 */
export const WEBHOOK_WINDOW_MS = 5 * 60_000;

/** The longest request body a routine that reads them takes, in UTF-16 units (NIC-1980). */
export const MAX_WEBHOOK_BODY_CHARS = 10_000;

/** The path a routine's webhook is served at. */
export function routineWebhookPath(id: number): string {
  return `/routines/${String(id)}/webhook`;
}

/** The routine a webhook path names, or undefined for any other path. */
export function routineOfWebhookPath(path: string): number | undefined {
  const match = WEBHOOK_PATH.exec(path);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/**
 * Logs why a request to a routine's webhook was refused, at most once a minute for each routine and
 * reason. Anyone can name a routine that has no webhook, so those share one line a minute.
 */
function logRefused(id: number, reason: string, now: Date): void {
  const kind = reason === "no-webhook" ? reason : `${reason} ${String(id)}`;
  logRefusal(`webhook ${kind}`, now, "coworker: refused a request to a routine's webhook", {
    routine: id,
    reason,
  });
}

/** What a webhook's sealed secret is bound to, so one routine's never opens for another. */
function binding(id: number): string {
  return `routine webhook\n${String(id)}`;
}

/** Turning a routine's webhook on and off, for `/coworker routine webhook`. */
export interface RoutineWebhooks {
  /**
   * Gives the workspace's routine a new secret, replacing any it had, and returns the webhook's URL
   * and the secret. With `readsBody`, a run it starts reads that request's body (NIC-1980).
   * Undefined when the workspace has no routine by that number.
   */
  turnOn(
    platform: NewRoutine["platform"],
    workspaceId: string,
    id: number,
    readsBody: boolean,
  ): Promise<{ readonly url: string; readonly secret: string } | undefined>;
  /** Deletes the routine's secret. False when the workspace has no routine by that number. */
  turnOff(platform: NewRoutine["platform"], workspaceId: string, id: number): Promise<boolean>;
}

/** The webhooks served at `origin`. Each secret is stored sealed with the grant key. */
export function createRoutineWebhooks(
  store: Pick<RoutineStore, "setWebhook">,
  grantKey: () => Promise<Buffer>,
  origin: string,
): RoutineWebhooks {
  return {
    async turnOn(platform, workspaceId, id, readsBody) {
      const secret = randomBytes(32).toString("base64url");
      const sealed = sealValue(await grantKey(), binding(id), secret);
      const stored = await store.setWebhook(platform, workspaceId, id, sealed, readsBody);
      return stored ? { url: `${origin}${routineWebhookPath(id)}`, secret } : undefined;
    },
    turnOff: (platform, workspaceId, id) => store.setWebhook(platform, workspaceId, id, undefined),
  };
}

export interface RoutineWebhookDeps {
  readonly store: Pick<RoutineStore, "webhook" | "takeWebhook">;
  readonly grantKey: () => Promise<Buffer>;
  /** Whether the kill switch is on. */
  readonly paused: () => Promise<boolean>;
  readonly now: () => Date;
}

/**
 * One request to a routine's webhook (NIC-1973). The body is read only to check the signature, and is
 * never logged. It is stored, for the run it starts to read as untrusted data, only when an admin
 * turned that on for the routine (NIC-1980). A longer one than `MAX_WEBHOOK_BODY_CHARS` then gets a
 * 413 and isn't recorded.
 *
 * The signature is Slack's scheme with the routine's own secret: `v0=` and the hex HMAC-SHA256 of
 * `v0:<timestamp>:<body>`. A request with a wrong or missing signature, one signed more than five
 * minutes from now, and one for a routine with no webhook all get the same 401. When the request
 * carries a signature, the log says which it was (NIC-2517, `logRefused`).
 *
 * A signed request makes the routine due now, and the scheduler starts it on its next pass, with
 * every check a scheduled run gets. It starts nothing, and is still answered 202, when:
 *
 * - its timestamp isn't later than the last one accepted, so a request sent again never counts;
 * - the kill switch is on, or the routine is paused;
 * - the webhook started the routine less than `WEBHOOK_WINDOW_MS` ago.
 *
 * A database error throws before the request is recorded, so the same request can be sent again.
 */
export async function handleRoutineWebhook(
  id: number,
  request: SignedRequest,
  deps: RoutineWebhookDeps,
): Promise<{ readonly status: number; readonly body: string }> {
  const now = deps.now();
  const refused = (reason: string) => {
    if (request.timestamp && request.signature) logRefused(id, reason, now);
    return { status: 401, body: "" };
  };
  const webhook = await deps.store.webhook(id);
  if (webhook === undefined) return refused("no-webhook");
  const { sealed, readsBody } = webhook;
  const secret = openValue(await deps.grantKey(), binding(id), sealed);
  if (typeof secret !== "string" || secret === "") return refused("unreadable-secret");
  const verified = verifySlackRequest(request, secret, now);
  if (!verified.ok) return refused(verified.reason);
  if (readsBody && request.rawBody.length > MAX_WEBHOOK_BODY_CHARS) {
    return {
      status: 413,
      body: `the body is over ${String(MAX_WEBHOOK_BODY_CHARS)} characters`,
    };
  }
  // A request that arrives while paused is recorded too, so it can't be sent again after a resume.
  const started = await deps.store.takeWebhook(id, sealed, {
    signedAt: new Date(Number(request.timestamp) * 1000),
    now,
    since: new Date(now.getTime() - WEBHOOK_WINDOW_MS),
    start: !(await deps.paused()),
    // Postgres text can't hold a NUL character.
    ...(readsBody &&
      request.rawBody !== "" && { body: request.rawBody.replaceAll("\0", "\uFFFD") }),
  });
  if (!started) return { status: 202, body: "not started" };
  console.log("coworker: a webhook started a routine", { routine: id });
  return { status: 202, body: "started" };
}
