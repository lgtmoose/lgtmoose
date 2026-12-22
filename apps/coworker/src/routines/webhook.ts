import { randomBytes } from "node:crypto";

import { verifySlackRequest, type SignedRequest } from "../chat/slack/verify.js";
import { openValue, sealValue } from "../grants/index.js";
import type { NewRoutine, RoutineStore } from "./store.js";

/** A routine's webhook path (NIC-1973), with its number. */
const WEBHOOK_PATH = /^\/routines\/(\d{1,15})\/webhook$/;

/**
 * After a webhook starts a routine, how long its webhook starts nothing more, so a burst of
 * requests makes one run.
 */
export const WEBHOOK_WINDOW_MS = 5 * 60_000;

/** The path a routine's webhook is served at. */
export function routineWebhookPath(id: number): string {
  return `/routines/${String(id)}/webhook`;
}

/** The routine a webhook path names, or undefined for any other path. */
export function routineOfWebhookPath(path: string): number | undefined {
  const match = WEBHOOK_PATH.exec(path);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** What a webhook's sealed secret is bound to, so one routine's never opens for another. */
function binding(id: number): string {
  return `routine webhook\n${String(id)}`;
}

/** Turning a routine's webhook on and off, for `/coworker routine webhook`. */
export interface RoutineWebhooks {
  /**
   * Gives the workspace's routine a new secret, replacing any it had, and returns the webhook's URL
   * and the secret. Undefined when the workspace has no routine by that number.
   */
  turnOn(
    platform: NewRoutine["platform"],
    workspaceId: string,
    id: number,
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
    async turnOn(platform, workspaceId, id) {
      const secret = randomBytes(32).toString("base64url");
      const sealed = sealValue(await grantKey(), binding(id), secret);
      const stored = await store.setWebhook(platform, workspaceId, id, sealed);
      return stored ? { url: `${origin}${routineWebhookPath(id)}`, secret } : undefined;
    },
    turnOff: (platform, workspaceId, id) => store.setWebhook(platform, workspaceId, id, undefined),
  };
}

export interface RoutineWebhookDeps {
  readonly store: Pick<RoutineStore, "webhook" | "acceptWebhook" | "startFromWebhook">;
  readonly grantKey: () => Promise<Buffer>;
  /** Whether the kill switch is on. */
  readonly paused: () => Promise<boolean>;
  readonly now: () => Date;
}

/**
 * One request to a routine's webhook (NIC-1973). The body is read only to check the signature: it is
 * never stored, logged or shown to the model, so a request says when to run and nothing else.
 *
 * The signature is Slack's scheme with the routine's own secret: `v0=` and the hex HMAC-SHA256 of
 * `v0:<timestamp>:<body>`. A request with a wrong or missing signature, one signed more than five
 * minutes from now, and one for a routine with no webhook all get the same 401.
 *
 * A signed request makes the routine due now, and the scheduler starts it on its next pass, with
 * every check a scheduled run gets. It starts nothing, and is still answered 202, when:
 *
 * - its timestamp isn't later than the last one accepted, so a request sent again never counts;
 * - the kill switch is on, or the routine is paused;
 * - the webhook started the routine less than `WEBHOOK_WINDOW_MS` ago.
 */
export async function handleRoutineWebhook(
  id: number,
  request: SignedRequest,
  deps: RoutineWebhookDeps,
): Promise<{ readonly status: number; readonly body: string }> {
  const refused = { status: 401, body: "" };
  const ignored = { status: 202, body: "not started" };
  const sealed = await deps.store.webhook(id);
  if (sealed === undefined) return refused;
  const secret = openValue(await deps.grantKey(), binding(id), sealed);
  if (typeof secret !== "string" || secret === "") return refused;
  const now = deps.now();
  if (!verifySlackRequest(request, secret, now).ok) return refused;
  // Before the switch is read, so a request refused while paused can't be sent again after.
  const signedAt = new Date(Number(request.timestamp) * 1000);
  if (!(await deps.store.acceptWebhook(id, sealed, signedAt))) return ignored;
  if (await deps.paused()) return ignored;
  const since = new Date(now.getTime() - WEBHOOK_WINDOW_MS);
  if (!(await deps.store.startFromWebhook(id, sealed, now, since))) return ignored;
  console.log("coworker: a webhook started a routine", { routine: id });
  return { status: 202, body: "started" };
}
