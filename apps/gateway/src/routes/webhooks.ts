import express, { Router, type RequestHandler } from "express";
import {
  commitStatusGroupId,
  installationGroupId,
  isCheckRerun,
  reviewJobGroupId,
  toCheckRerun,
  toCommitStatus,
  toInstallationJob,
  toReviewJob,
} from "@lgtmoose/core";
import {
  buildGatewayRateLimitedEmf,
  buildGatewaySpamBlockedEmf,
  createCloudAbuseGuard,
  extractWebhookAbuseContext,
  readCloudAbuseGuardConfig,
  type GatewayAbuseGuard,
} from "../abuse-guard.js";
import { MAX_WEBHOOK_BYTES } from "../paths.js";
import type { JobQueue, WebhookSecretSource } from "../ports.js";
import { parseSignature, signatureMatches } from "../signature.js";

export interface WebhookDeps {
  secrets: WebhookSecretSource;
  queue: JobQueue;
  /** GitHub orgs or users whose repositories may be reviewed. */
  allowedOrgs: readonly string[];
  /**
   * Multi-tenant Cloud mode: allows webhooks for any GitHub installation to queue jobs for
   * active-tenant database gating instead of filtering by `allowedOrgs`.
   */
  cloudInstallations?: boolean;
  /** Bots whose opened, ready and pushed PRs start reviews (the deploy config's `autoReviewBots`). */
  autoReviewBots?: readonly string[];
  /** Optional Cloud webhook abuse guard override (defaults to env config when `cloudInstallations === true`). */
  abuseGuard?: GatewayAbuseGuard;
  /** Optional structured logger for ignored/dropped webhook diagnostics (never logs secrets/PII). */
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Injectable clock for tests. */
  now?: () => Date;
}

/**
 * GitHub webhook deliveries.
 *
 * The body is parsed as raw bytes on this route only: the signature in `X-Hub-Signature-256` is
 * an HMAC of the exact bytes GitHub sent, so any JSON parsing before verification would break it.
 * `req.body` is therefore a Buffer here, and the handler parses it itself after verifying.
 */
export function webhooksRouter(
  deps: WebhookDeps,
  maxBytes: string | number = MAX_WEBHOOK_BYTES,
): Router {
  const router = Router();

  router.post(
    "/github",
    express.raw({ type: () => true, limit: maxBytes }),
    githubWebhookHandler(deps),
  );

  return router;
}

/** GitHub's delivery IDs are GUIDs; anything SQS couldn't take as a deduplication ID is refused. */
const DELIVERY_ID = /^[\w.:-]{1,128}$/;

/**
 * Verify, parse, normalise, enqueue: nothing else, so GitHub's 10-second timeout is never close.
 * Responses:
 * - 400 empty body, missing headers or an unparseable payload
 * - 401 missing or bad signature, deliberately without saying which
 * - 403 `{ error, ignored }` for Cloud spam/blocked installations or excessive repo counts
 * - 429 `{ error, retryAfterSeconds }` with `Retry-After` when a Cloud installation exceeds its rate limit
 * - 200 `{ ok: true }` for ping, `{ ignored: reason }` for deliveries that aren't jobs
 * - 202 `{ queued: true }` once the job is on the queue
 * - 500 (via the error handler) when the secret or queue fails, so GitHub marks the delivery
 *   failed and it can be redelivered
 */
export function githubWebhookHandler(deps: WebhookDeps): RequestHandler {
  const now = deps.now ?? (() => new Date());
  const abuseGuard =
    deps.cloudInstallations === true
      ? (deps.abuseGuard ?? createCloudAbuseGuard(readCloudAbuseGuardConfig(process.env)))
      : undefined;
  const logIgnored = (event: string, deliveryId: string, reason: string) => {
    deps.log?.("webhook ignored", {
      event,
      deliveryId,
      reason,
      ...(deps.cloudInstallations === true
        ? {
            _aws: {
              Timestamp: now().getTime(),
              CloudWatchMetrics: [
                {
                  Namespace: "LGTMoose",
                  Dimensions: [["Component"]],
                  Metrics: [{ Name: "GatewayWebhookIgnored", Unit: "Count" }],
                },
              ],
            },
            Component: "gateway",
            GatewayWebhookIgnored: 1,
          }
        : {}),
    });
  };

  return async (req, res) => {
    // No body at all (express.raw leaves req.body unset) or an empty one: a client error.
    if (req.body === undefined || (Buffer.isBuffer(req.body) && req.body.length === 0)) {
      res.status(400).json({ error: "Empty body" });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      throw new Error("webhook body was parsed before signature verification");
    }
    const body = req.body;

    // Nothing in the request is trusted, headers included, until the signature checks out.
    if (!(await verified(deps.secrets, body, req.get("x-hub-signature-256")))) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const event = req.get("x-github-event");
    const deliveryId = req.get("x-github-delivery");
    if (event === undefined || event === "") {
      res.status(400).json({ error: "Missing X-GitHub-Event header" });
      return;
    }
    if (deliveryId === undefined || !DELIVERY_ID.test(deliveryId)) {
      res.status(400).json({ error: "Missing or invalid X-GitHub-Delivery header" });
      return;
    }

    const parsed = parsePayload(body, req.get("content-type"));
    if (parsed === undefined) {
      res.status(400).json({ error: "Invalid payload" });
      return;
    }

    if (event === "ping") {
      res.status(200).json({ ok: true });
      return;
    }

    if (abuseGuard !== undefined) {
      const ctx = extractWebhookAbuseContext(event, parsed.payload);
      const decision = abuseGuard.check({
        event,
        installationId: ctx.installationId,
        accountLogin: ctx.accountLogin,
        repoCount: ctx.repoCount,
        now: now(),
      });
      if (!decision.allowed) {
        if (decision.kind === "spam") {
          deps.log?.(
            "webhook blocked by spam guard",
            buildGatewaySpamBlockedEmf({
              event,
              deliveryId,
              reason: decision.reason,
              installationId: decision.installationId,
              repoCount: decision.repoCount,
              now: now(),
            }),
          );
          res.status(403).json({
            error: "Webhook delivery blocked",
            ignored: decision.reason,
          });
          return;
        }
        deps.log?.(
          "webhook rate limited",
          buildGatewayRateLimitedEmf({
            event,
            deliveryId,
            installationId: decision.installationId,
            retryAfterSeconds: decision.retryAfterSeconds,
            limitPerMin: decision.limitPerMin,
            now: now(),
          }),
        );
        res.set("Retry-After", String(decision.retryAfterSeconds));
        res.status(429).json({
          error: "Too many webhook deliveries for installation",
          retryAfterSeconds: decision.retryAfterSeconds,
        });
        return;
      }
    }

    if (event === "installation" || event === "installation_repositories") {
      const installation = toInstallationJob(event, parsed.payload, {
        deliveryId,
        allowedOrgs: deps.allowedOrgs,
        ...(deps.cloudInstallations === undefined
          ? {}
          : { cloudInstallations: deps.cloudInstallations }),
        receivedAt: now(),
      });
      if ("ignored" in installation) {
        logIgnored(event, deliveryId, installation.ignored);
        res.status(200).json({ ignored: installation.ignored });
        return;
      }
      await deps.queue.send(installation, {
        groupId: installationGroupId(installation.installationId),
        dedupeId: deliveryId,
      });
      res.status(202).json({ queued: true });
      return;
    }

    // Both name a commit, not a pull request.
    const rerun = isCheckRerun(event, parsed.payload);
    if (event === "status" || rerun) {
      const options = {
        deliveryId,
        allowedOrgs: deps.allowedOrgs,
        ...(deps.cloudInstallations === undefined
          ? {}
          : { cloudInstallations: deps.cloudInstallations }),
        receivedAt: now(),
      };
      const status = rerun
        ? toCheckRerun(event, parsed.payload, options)
        : toCommitStatus(parsed.payload, options);
      if ("ignored" in status) {
        logIgnored(event, deliveryId, status.ignored);
        res.status(200).json({ ignored: status.ignored });
        return;
      }
      await deps.queue.send(status, {
        groupId: commitStatusGroupId(status.repo, status.sha),
        dedupeId: deliveryId,
      });
      res.status(202).json({ queued: true });
      return;
    }

    const result = toReviewJob(event, parsed.payload, {
      deliveryId,
      allowedOrgs: deps.allowedOrgs,
      ...(deps.cloudInstallations === undefined
        ? {}
        : { cloudInstallations: deps.cloudInstallations }),
      ...(deps.autoReviewBots === undefined ? {} : { autoReviewBots: deps.autoReviewBots }),
      receivedAt: now(),
    });
    if ("ignored" in result) {
      logIgnored(event, deliveryId, result.ignored);
      res.status(200).json({ ignored: result.ignored });
      return;
    }

    await deps.queue.send(result, { groupId: reviewJobGroupId(result), dedupeId: deliveryId });
    res.status(202).json({ queued: true });
  };
}

/**
 * Checks the signature against the cached secret, then once more against a fresh copy if that
 * differs: after a rotation the cache holds the old secret until it expires, and GitHub already
 * signs with the new one. A missing or malformed header fails without touching the secret at all.
 */
export async function verified(
  secrets: WebhookSecretSource,
  body: Buffer,
  header: string | undefined,
  matches: typeof signatureMatches = signatureMatches,
): Promise<boolean> {
  const signature = parseSignature(header);
  if (signature === undefined) return false;
  const cached = await secrets.get();
  if (matches(body, signature, cached)) return true;
  const fresh = await secrets.get({ refresh: true });
  // The refresh is throttled, so it often hands back the same secret: don't HMAC a (up to 25 MB)
  // body a second time when the answer can't change.
  return fresh !== cached && matches(body, signature, fresh);
}

/**
 * GitHub sends either `application/json` or `application/x-www-form-urlencoded` with the JSON in
 * a `payload` field, depending on the App's settings. Returns undefined when neither parses.
 */
export function parsePayload(
  body: Buffer,
  contentType: string | undefined,
): { payload: unknown } | undefined {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  let text: string | null = body.toString("utf8");
  if (mediaType === "application/x-www-form-urlencoded") {
    text = new URLSearchParams(text).get("payload");
    if (text === null) return undefined;
  }
  try {
    return { payload: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}
