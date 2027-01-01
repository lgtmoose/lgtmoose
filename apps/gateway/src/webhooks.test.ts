import { readFileSync } from "node:fs";
import type {
  CheckRerunJob,
  CommitStatusJob,
  InstallationLifecycleJob,
  ReviewJob,
} from "@lgtmoose/core";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { ROUTES } from "./paths.js";
import type { JobQueue, WebhookSecretSource, SendOptions } from "./ports.js";
import { parsePayload, verified } from "./routes/webhooks.js";
import { parseSignature, signBody, signatureMatches } from "./signature.js";

const SECRET = "It's a Secret to Everybody";
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
const NOW = new Date("2026-11-12T10:00:00.000Z");

/** Recorded-style payloads: real GitHub shapes, trimmed, with made-up orgs, users and IDs. */
function fixture(name: string): Buffer {
  return readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url));
}

/** The fixture fields tests change. */
interface Fixture {
  action: string;
  pull_request: { draft: boolean; labels: { name: string }[] };
  sender: Record<string, unknown>;
  repository: { full_name: string; owner: { login: string } };
  comment: { body: string };
  label?: { name: string };
}

/** A fixture with some fields changed, re-serialised (and so re-signed) like a new delivery. */
function modified(name: string, change: (payload: Fixture) => void): string {
  const payload = JSON.parse(fixture(name).toString("utf8")) as Fixture;
  change(payload);
  return JSON.stringify(payload);
}

/** A secret store whose value can be rotated; `get` counts calls and records refreshes. */
function rotatingSecrets(initial: string) {
  let current = initial;
  let cached = initial;
  const get = vi.fn(async (options?: { refresh?: boolean }) => {
    if (options?.refresh === true) cached = current;
    return cached;
  });
  const store: WebhookSecretSource = { get };
  return { store, get, rotate: (next: string) => void (current = next) };
}

function setup(
  options: {
    secrets?: WebhookSecretSource;
    send?: JobQueue["send"];
    cloudInstallations?: boolean;
  } = {},
) {
  const sent: {
    job: ReviewJob | CommitStatusJob | CheckRerunJob | InstallationLifecycleJob;
    options: SendOptions;
  }[] = [];
  const send = vi.fn(
    options.send ??
      (async (
        job: ReviewJob | CommitStatusJob | CheckRerunJob | InstallationLifecycleJob,
        sendOptions: SendOptions,
      ) => {
        sent.push({ job, options: sendOptions });
      }),
  );
  const app = createApp(
    { version: "test", trustProxyHops: 0 },
    {
      secrets: options.secrets ?? { get: async () => SECRET },
      queue: { send },
      allowedOrgs: ["Acme-Corp"],
      autoReviewBots: ["claude[bot]"],
      ...(options.cloudInstallations === undefined
        ? {}
        : { cloudInstallations: options.cloudInstallations }),
      now: () => NOW,
    },
  );
  return { app, send, sent };
}

interface DeliverOptions {
  event?: string | undefined;
  delivery?: string | undefined;
  signature?: string | undefined;
  secret?: string;
  contentType?: string;
}

function deliver(
  app: ReturnType<typeof setup>["app"],
  body: Buffer | string,
  opts: DeliverOptions = {},
) {
  const has = (key: keyof DeliverOptions) => Object.prototype.hasOwnProperty.call(opts, key);
  const req = request(app)
    .post(ROUTES.githubWebhook)
    .set("content-type", opts.contentType ?? "application/json")
    .set("user-agent", "GitHub-Hookshot/abc1234");
  const event = has("event") ? opts.event : "pull_request";
  const delivery = has("delivery") ? opts.delivery : DELIVERY;
  const signature = has("signature") ? opts.signature : signBody(body, opts.secret ?? SECRET);
  if (event !== undefined) req.set("x-github-event", event);
  if (delivery !== undefined) req.set("x-github-delivery", delivery);
  if (signature !== undefined) req.set("x-hub-signature-256", signature);
  // superagent JSON-encodes a Buffer sent as application/json, but sends a string as-is.
  return req.send(Buffer.isBuffer(body) ? body.toString("utf8") : body);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signature helpers", () => {
  it("matches GitHub's documented test vector", () => {
    // https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
    const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    expect(signBody("Hello, World!", SECRET)).toBe(header);
    const signature = parseSignature(header);
    expect(signature).toBeDefined();
    expect(signatureMatches(Buffer.from("Hello, World!"), signature as Buffer, SECRET)).toBe(true);
    expect(signatureMatches(Buffer.from("Hello, World?"), signature as Buffer, SECRET)).toBe(false);
  });

  it("rejects malformed headers before any comparison", () => {
    const hex = "a".repeat(64);
    for (const header of [
      undefined,
      "",
      hex,
      `sha1=${"a".repeat(40)}`,
      `sha256=${"a".repeat(63)}`,
      `sha256=${"a".repeat(66)}`,
      `sha256=${"g".repeat(64)}`,
      ` sha256=${hex}`,
    ]) {
      expect(parseSignature(header)).toBeUndefined();
    }
    expect(parseSignature(`sha256=${hex.toUpperCase()}`)).toHaveLength(32);
  });

  it("never verifies with an empty secret or a digest of the wrong length", () => {
    const body = Buffer.from("x");
    const emptyKeyDigest = parseSignature(signBody(body, "")) as Buffer;
    expect(signatureMatches(body, emptyKeyDigest, "")).toBe(false);
    expect(signatureMatches(body, Buffer.alloc(16), SECRET)).toBe(false);
  });
});

describe("POST /webhooks/github: queued jobs", () => {
  it("queues a signed pull_request.opened with the PR as the group and the delivery as dedupe ID", async () => {
    const { app, sent } = setup();
    const response = await deliver(app, fixture("pull_request.opened"));
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ queued: true });
    expect(sent).toEqual([
      {
        job: {
          kind: "pr_opened",
          deliveryId: DELIVERY,
          installationId: 55667788,
          repo: "acme-corp/widgets",
          githubRepoId: 812345678,
          prNumber: 42,
          headSha: "6dcb09b5b57875f334f61aebed695e2e4193db5e",
          actor: "octo-dev",
          receivedAt: NOW.toISOString(),
          // The PR's updated_at in the fixture: the dispatcher orders a PR's jobs by it.
          eventAt: "2026-11-12T09:58:11.000Z",
        },
        options: { groupId: "acme-corp/widgets#42", dedupeId: DELIVERY },
      },
    ]);
  });

  it("queues a label added, with its name, and a bot's marked for the repo to trust or not", async () => {
    const { app, sent } = setup();
    const human = modified("pull_request.opened", (p) => {
      p.action = "labeled";
      p.label = { name: "lgtmoose:review" };
    });
    expect((await deliver(app, human)).status).toBe(202);
    const agent = modified("pull_request.opened", (p) => {
      p.action = "labeled";
      p.label = { name: "lgtmoose:review" };
      p.sender = { login: "claude[bot]", id: 3, type: "Bot" };
    });
    expect((await deliver(app, agent)).status).toBe(202);
    expect(sent.map((entry) => entry.job)).toEqual([
      expect.objectContaining({ kind: "pr_labeled", label: "lgtmoose:review", actor: "octo-dev" }),
      expect.objectContaining({ kind: "pr_labeled", actor: "claude[bot]", botActor: true }),
    ]);
    expect(sent[0]?.job).not.toHaveProperty("botActor");
  });

  it.each([
    ["pull_request", "pull_request.synchronize", { kind: "pr_updated" }],
    ["pull_request", "pull_request.ready_for_review", { kind: "pr_ready" }],
    ["pull_request", "pull_request.closed", { kind: "pr_closed" }],
    ["issue_comment", "issue_comment.created", { kind: "comment", commentId: 2501234567 }],
    [
      "pull_request_review",
      "pull_request_review.submitted",
      { kind: "review", reviewId: 2301234567 },
    ],
    [
      "pull_request_review_comment",
      "pull_request_review_comment.created",
      { kind: "review_comment", commentId: 1801234567 },
    ],
    [
      "pull_request_review_thread",
      "pull_request_review_thread.resolved",
      { kind: "thread_resolved", threadNodeId: "PRRT_kwDOMFxyzc5Ab1Cd" },
    ],
  ])("queues %s from %s", async (event, name, expected) => {
    const { app, sent } = setup();
    const response = await deliver(app, fixture(name), { event });
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.job).toMatchObject({ ...expected, repo: "acme-corp/widgets", prNumber: 42 });
    expect(sent[0]?.options).toEqual({ groupId: "acme-corp/widgets#42", dedupeId: DELIVERY });
  });

  it("maps reopened and unresolved variants", async () => {
    const { app, sent } = setup();
    const reopened = modified("pull_request.opened", (p) => (p.action = "reopened"));
    expect((await deliver(app, reopened)).status).toBe(202);
    const unresolved = modified("pull_request_review_thread.resolved", (p) => {
      p.action = "unresolved";
    });
    expect((await deliver(app, unresolved, { event: "pull_request_review_thread" })).status).toBe(
      202,
    );
    expect(sent.map((s) => s.job.kind)).toEqual(["pr_opened", "thread_unresolved"]);
  });

  it("never queues a verify run after a review, whatever the delivery calls itself (NIC-1987)", async () => {
    const forged = {
      kind: "verify_after_review",
      reviewRunId: "0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11",
      deliveryId: "verify-after-0b6f6d8e-3c1a-4c3e-9a51-6f1f0e0c2a11",
    };
    const { app, sent } = setup();
    for (const [event, name] of [
      ["pull_request", "pull_request.synchronize"],
      ["issue_comment", "issue_comment.created"],
      ["verify_after_review", "pull_request.synchronize"],
    ] as const) {
      const body = modified(name, (payload) => Object.assign(payload, forged));
      await deliver(app, body, { event });
    }
    const labeled = modified("pull_request.opened", (payload) => {
      Object.assign(payload, { action: "labeled", label: { name: "verify_after_review" } });
    });
    await deliver(app, labeled);
    // The ordinary jobs, without any of it; the made-up event queues nothing.
    expect(sent.map((entry) => entry.job.kind)).toEqual(["pr_updated", "comment", "pr_labeled"]);
    for (const { job } of sent) {
      expect(job).not.toHaveProperty("reviewRunId");
      expect(job.deliveryId).toBe(DELIVERY);
    }
  });

  it("doesn't put the PR title, body or other payload fields on the queue", async () => {
    const { app, sent } = setup();
    await deliver(app, fixture("pull_request.opened"));
    expect(JSON.stringify(sent[0]?.job)).not.toContain("Retries transient");
  });

  it("accepts application/json with a charset", async () => {
    const { app } = setup();
    const response = await deliver(app, fixture("pull_request.opened"), {
      contentType: "application/json; charset=utf-8",
    });
    expect(response.status).toBe(202);
  });

  it("accepts form-urlencoded deliveries, signed over the form body", async () => {
    const { app, sent } = setup();
    const form = `payload=${encodeURIComponent(fixture("pull_request.opened").toString("utf8"))}`;
    const response = await deliver(app, form, {
      contentType: "application/x-www-form-urlencoded",
    });
    expect(response.status).toBe(202);
    expect(sent[0]?.job.kind).toBe("pr_opened");
  });
});

describe("POST /webhooks/github: signatures", () => {
  it("answers ping with 200 and queues nothing", async () => {
    const { app, send } = setup();
    const response = await deliver(app, fixture("ping"), { event: "ping" });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a wrong, missing or malformed signature with the same bare 401", async () => {
    const { app, send } = setup();
    const body = fixture("pull_request.opened");
    const responses = [
      await deliver(app, body, { secret: "not the secret" }),
      await deliver(app, body, { signature: signBody("other body", SECRET) }),
      await deliver(app, body, { signature: undefined }),
      await deliver(app, body, { signature: "sha256=zz" }),
      await deliver(app, body, { signature: signBody(body, SECRET).replace("sha256=", "sha1=") }),
      await deliver(app, body, { signature: signBody(body, SECRET).slice(0, -2) }),
    ];
    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("checks the signature before the headers or the JSON", async () => {
    const { app } = setup();
    const response = await deliver(app, "{not json", {
      event: undefined,
      delivery: undefined,
      secret: "wrong",
    });
    expect(response.status).toBe(401);
  });

  it("doesn't look the secret up for a missing or malformed signature", async () => {
    const secrets = rotatingSecrets(SECRET);
    const { app } = setup({ secrets: secrets.store });
    await deliver(app, fixture("pull_request.opened"), { signature: undefined });
    await deliver(app, fixture("pull_request.opened"), { signature: "sha256=nope" });
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it("accepts a rotated secret after one refetch", async () => {
    const secrets = rotatingSecrets("old-secret");
    const { app, send } = setup({ secrets: secrets.store });
    secrets.rotate("new-secret");
    const response = await deliver(app, fixture("pull_request.opened"), { secret: "new-secret" });
    expect(response.status).toBe(202);
    expect(send).toHaveBeenCalledOnce();
    expect(secrets.get.mock.calls).toEqual([[], [{ refresh: true }]]);

    // The fresh secret is now the cached one: no further refreshes.
    secrets.get.mockClear();
    await deliver(app, fixture("pull_request.opened"), { secret: "new-secret" });
    expect(secrets.get.mock.calls).toEqual([[]]);
  });

  it("refetches only once for a forged signature, then gives up", async () => {
    const secrets = rotatingSecrets(SECRET);
    const { app } = setup({ secrets: secrets.store });
    const response = await deliver(app, fixture("pull_request.opened"), { secret: "forged" });
    expect(response.status).toBe(401);
    expect(secrets.get).toHaveBeenCalledTimes(2);
  });
});

describe("POST /webhooks/github: bad requests", () => {
  it("needs X-GitHub-Event and X-GitHub-Delivery", async () => {
    const { app, send } = setup();
    const body = fixture("pull_request.opened");
    const noEvent = await deliver(app, body, { event: undefined });
    expect(noEvent.status).toBe(400);
    expect(noEvent.body).toEqual({ error: "Missing X-GitHub-Event header" });
    for (const delivery of [undefined, "", "../../etc", "x".repeat(129)]) {
      const response = await deliver(app, body, { delivery });
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: "Missing or invalid X-GitHub-Delivery header" });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("answers invalid JSON after a valid signature with 400", async () => {
    const { app, send } = setup();
    // (Empty bodies are a 400 too; app.test.ts covers those.)
    for (const body of ["{not json", "payload=", "[1,"]) {
      const response = await deliver(app, body);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: "Invalid payload" });
    }
    const noField = await deliver(app, "other=1", {
      contentType: "application/x-www-form-urlencoded",
    });
    expect(noField.status).toBe(400);
    const badField = await deliver(app, "payload=%7Bnope", {
      contentType: "application/x-www-form-urlencoded",
    });
    expect(badField.status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("POST /webhooks/github: listed bots (autoReviewBots)", () => {
  it("queues a listed bot's push", async () => {
    const { app, sent } = setup();
    const body = modified("pull_request.synchronize", (p) => {
      p.sender = { login: "claude[bot]", id: 3, type: "Bot" };
    });
    expect((await deliver(app, body)).status).toBe(202);
    expect(sent.map(({ job }) => job)).toMatchObject([
      { kind: "pr_updated", actor: "claude[bot]", botActor: true },
    ]);
  });
});

describe("POST /webhooks/github: ignored deliveries", () => {
  const cases: [string, string, string | Buffer, string][] = [
    [
      "draft PRs",
      "pull_request",
      modified("pull_request.opened", (p) => (p.pull_request.draft = true)),
      "draft pull request",
    ],
    [
      "bot senders",
      "pull_request",
      modified("pull_request.synchronize", (p) => {
        p.sender = { login: "lgtmoose[bot]", id: 1, type: "Bot" };
      }),
      "bot sender: lgtmoose[bot]",
    ],
    [
      "our own App's comments",
      "issue_comment",
      modified("issue_comment.created", (p) => {
        p.sender = { login: "lgtmoose-reviewer[bot]", id: 2, type: "Bot" };
        // A bot's comment gets past the gateway only when a line asks for a review (a trusted
        // agent's, which the conversation handler checks); our summaries and replies don't.
        p.comment.body = "Reviewed 3 files. Comment `@lgtmoose review` to review again.";
      }),
      "bot sender: lgtmoose-reviewer[bot]",
    ],
    [
      "PRs labelled skip-lgtmoose",
      "pull_request",
      modified("pull_request.opened", (p) => p.pull_request.labels.push({ name: "skip-lgtmoose" })),
      "labelled skip-lgtmoose",
    ],
    [
      "owners not in allowedOrgs",
      "pull_request",
      modified("pull_request.opened", (p) => {
        p.repository.full_name = "someone-else/widgets";
        p.repository.owner.login = "someone-else";
      }),
      "owner not allowed: someone-else",
    ],
    [
      "comments on plain issues",
      "issue_comment",
      fixture("issue_comment.created.issue"),
      "not a pull request",
    ],
    [
      "unsupported actions",
      "pull_request",
      modified("pull_request.opened", (p) => (p.action = "edited")),
      "edited without a new base",
    ],
    ["unsupported events", "push", '{"ref":"refs/heads/main"}', "unsupported event: push"],
  ];

  it.each(cases)("ignores %s with a reason", async (_name, event, body, reason) => {
    const { app, send } = setup();
    const response = await deliver(app, body, { event });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ignored: reason });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("POST /webhooks/github: failures", () => {
  it("answers 500 when the queue fails, so GitHub can redeliver, without leaking why", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = setup({
      send: async () => {
        throw new Error("AccessDenied for arn:aws:sqs:us-east-1:123456789012:jobs.fifo");
      },
    });
    const response = await deliver(app, fixture("pull_request.opened"));
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect(response.text).not.toContain("arn:aws");
    expect(log).toHaveBeenCalled();
  });

  it("answers 500 when the secret can't be read, without leaking why", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const secrets: WebhookSecretSource = {
      get: async () => {
        throw new Error("ResourceNotFoundException: lgtmoose/github-webhook-secret");
      },
    };
    const { app, send } = setup({ secrets });
    const response = await deliver(app, fixture("pull_request.opened"));
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal server error" });
    expect(response.text).not.toContain("ResourceNotFound");
    expect(send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  });
});

describe("verified", () => {
  const body = Buffer.from('{"zen":"x"}');
  const header = signBody(body, "the-real-secret");

  function source(values: { cached: string; fresh: string }): WebhookSecretSource {
    return { get: async (opts) => (opts?.refresh ? values.fresh : values.cached) };
  }

  it("doesn't check the same secret twice when the refresh returns the cached value", async () => {
    const matches = vi.fn(signatureMatches);
    const same = source({ cached: "stale", fresh: "stale" });
    expect(await verified(same, body, header, matches)).toBe(false);
    expect(matches).toHaveBeenCalledTimes(1);
  });

  it("checks again when the refresh returns a different (rotated) secret", async () => {
    const matches = vi.fn(signatureMatches);
    const rotated = source({ cached: "stale", fresh: "the-real-secret" });
    expect(await verified(rotated, body, header, matches)).toBe(true);
    expect(matches).toHaveBeenCalledTimes(2);
  });
});

describe("POST /webhooks/github: commit statuses", () => {
  const sha = "6dcb09b5b57875f334f61aebed695e2e4193db5e";

  it("queues a status by repository and commit, not by a pull request", async () => {
    const { app, sent } = setup();
    const body = JSON.stringify({
      sha,
      state: "success",
      context: "ci/circleci",
      repository: { full_name: "acme-corp/widgets", owner: { login: "acme-corp" } },
      installation: { id: 55667788 },
    });
    const response = await deliver(app, body, { event: "status" });
    expect(response.status).toBe(202);
    expect(sent).toEqual([
      {
        job: {
          kind: "commit_status",
          deliveryId: DELIVERY,
          installationId: 55667788,
          repo: "acme-corp/widgets",
          sha,
          receivedAt: NOW.toISOString(),
        },
        options: { groupId: `acme-corp/widgets#${sha}`, dedupeId: DELIVERY },
      },
    ]);
  });

  it.each([
    ["check_run", "checkRunId"],
    ["check_suite", "checkSuiteId"],
  ])(
    "queues a re-run of a %s by its commit, with no pull request (NIC-2114)",
    async (event, id) => {
      const { app, sent } = setup();
      const sha = "a".repeat(40);
      const body = JSON.stringify({
        action: "rerequested",
        [event]: { id: 91, head_sha: sha, pull_requests: [] },
        repository: { full_name: "acme-corp/widgets", owner: { login: "acme-corp" } },
        installation: { id: 55667788 },
        sender: { login: "dev", type: "User" },
      });
      const response = await deliver(app, body, { event });
      expect(response.status).toBe(202);
      expect(sent).toEqual([
        {
          job: {
            kind: "check_rerun",
            deliveryId: DELIVERY,
            installationId: 55667788,
            repo: "acme-corp/widgets",
            sha,
            [id]: 91,
            actor: "dev",
            receivedAt: NOW.toISOString(),
          },
          options: { groupId: `acme-corp/widgets#${sha}`, dedupeId: DELIVERY },
        },
      ]);
    },
  );

  it("ignores a check run instead of queueing one job per check", async () => {
    const { app, sent } = setup();
    const response = await deliver(app, fixture("pull_request.opened"), { event: "check_run" });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ignored: "check runs are covered by the check suite" });
    expect(sent).toEqual([]);
  });
});

describe("parsePayload", () => {
  it("parses JSON and form bodies, and nothing else", () => {
    const json = Buffer.from('{"a":1}');
    expect(parsePayload(json, "application/json")).toEqual({ payload: { a: 1 } });
    expect(parsePayload(json, undefined)).toEqual({ payload: { a: 1 } });
    const form = Buffer.from(`payload=${encodeURIComponent('{"a":1}')}`);
    expect(parsePayload(form, "Application/X-WWW-Form-Urlencoded; charset=utf-8")).toEqual({
      payload: { a: 1 },
    });
    expect(parsePayload(form, "application/json")).toBeUndefined();
    expect(parsePayload(Buffer.from("{"), "application/json")).toBeUndefined();
  });
});

describe("POST /webhooks/github: installation lifecycle", () => {
  const installationPayload = {
    id: 55667788,
    account: { id: 9911, login: "New-Cloud-Org", type: "Organization" },
    repository_selection: "selected",
    created_at: "2026-11-12T09:00:00Z",
    updated_at: "2026-11-12T09:30:00Z",
  };

  it("queues installation.created in Cloud mode with installation#<id> FIFO group and delivery dedupeId", async () => {
    const { app, sent } = setup({ cloudInstallations: true });
    const body = JSON.stringify({
      action: "created",
      installation: installationPayload,
      repositories: [
        { id: 10, full_name: "New-Cloud-Org/api", private: true },
        { id: 11, full_name: "New-Cloud-Org/web", private: false },
      ],
    });
    const response = await deliver(app, body, { event: "installation" });
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ queued: true });
    expect(sent).toEqual([
      {
        job: {
          kind: "installation",
          action: "created",
          deliveryId: DELIVERY,
          installationId: 55667788,
          accountId: 9911,
          login: "New-Cloud-Org",
          accountType: "Organization",
          repositorySelection: "selected",
          repositoriesAdded: [
            { id: 10, fullName: "New-Cloud-Org/api", private: true },
            { id: 11, fullName: "New-Cloud-Org/web", private: false },
          ],
          receivedAt: NOW.toISOString(),
          eventAt: "2026-11-12T09:30:00.000Z",
        },
        options: { groupId: "installation#55667788", dedupeId: DELIVERY },
      },
    ]);
  });

  it("queues installation_repositories added and removed events", async () => {
    const { app, sent } = setup({ cloudInstallations: true });
    const body = JSON.stringify({
      action: "removed",
      installation: installationPayload,
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [{ id: 10, full_name: "New-Cloud-Org/api", private: true }],
    });
    const response = await deliver(app, body, { event: "installation_repositories" });
    expect(response.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.job).toMatchObject({
      kind: "installation_repositories",
      action: "removed",
      installationId: 55667788,
      repositoriesRemoved: [{ id: 10, fullName: "New-Cloud-Org/api", private: true }],
    });
    expect(sent[0]?.options).toEqual({ groupId: "installation#55667788", dedupeId: DELIVERY });
  });

  it("rejects invalid signatures on installation webhooks and enforces allowedOrgs in self-hosted mode", async () => {
    const { app, sent } = setup({ cloudInstallations: false });
    const body = JSON.stringify({
      action: "created",
      installation: installationPayload,
    });
    const badSig = await deliver(app, body, { event: "installation", secret: "wrong" });
    expect(badSig.status).toBe(401);

    const disallowed = await deliver(app, body, { event: "installation" });
    expect(disallowed.status).toBe(200);
    expect(disallowed.body).toEqual({ ignored: "owner not allowed: New-Cloud-Org" });

    const allowedBody = JSON.stringify({
      action: "suspend",
      installation: {
        ...installationPayload,
        account: { id: 1, login: "acme-corp", type: "Organization" },
      },
    });
    const allowed = await deliver(app, allowedBody, { event: "installation" });
    expect(allowed.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.job).toMatchObject({
      kind: "installation",
      action: "suspend",
      login: "acme-corp",
    });
  });

  it("queues PR, comment, and status webhooks for non-allowedOrgs accounts in Cloud mode and drops missing installationId cleanly", async () => {
    const sent: { job: unknown; options: SendOptions }[] = [];
    const logged: { message: string; fields?: Record<string, unknown> }[] = [];
    const cloudApp = createApp(
      { version: "1.0.0", trustProxyHops: 0 },
      {
        secrets: { get: async () => SECRET },
        queue: {
          send: async (job, opts) => {
            sent.push({ job, options: opts });
          },
        },
        allowedOrgs: [],
        cloudInstallations: true,
        log: (message, fields) => {
          logged.push({ message, ...(fields === undefined ? {} : { fields }) });
        },
        now: () => NOW,
      },
    );

    const prBody = modified("pull_request.opened", (payload) => {
      payload.repository = {
        full_name: "External-Cloud/service",
        owner: { login: "External-Cloud" },
      };
    });
    const prRes = await deliver(cloudApp, prBody, { event: "pull_request" });
    expect(prRes.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.job).toMatchObject({
      kind: "pr_opened",
      installationId: expect.any(Number),
      repo: "External-Cloud/service",
    });

    const commentBody = modified("issue_comment.created", (payload) => {
      payload.repository = {
        full_name: "External-Cloud/service",
        owner: { login: "External-Cloud" },
      };
    });
    const commentRes = await deliver(cloudApp, commentBody, { event: "issue_comment" });
    expect(commentRes.status).toBe(202);

    const statusBody = JSON.stringify({
      sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      repository: { full_name: "External-Cloud/service", owner: { login: "External-Cloud" } },
      installation: { id: 8899 },
    });
    const statusRes = await deliver(cloudApp, statusBody, { event: "status" });
    expect(statusRes.status).toBe(202);
    expect(sent).toHaveLength(3);

    const missingInstallBody = JSON.stringify({
      sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      repository: { full_name: "External-Cloud/service", owner: { login: "External-Cloud" } },
    });
    const dropped = await deliver(cloudApp, missingInstallBody, { event: "status" });
    expect(dropped.status).toBe(200);
    expect(dropped.body).toEqual({
      ignored: "payload is missing the repository, installation or SHA",
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]?.fields).toMatchObject({
      event: "status",
      Component: "gateway",
      GatewayWebhookIgnored: 1,
    });
  });

  it("enforces Cloud rate limit (429 + Retry-After + EMF) and spam-install guard (403 + EMF) while bypassing self-hosted", async () => {
    const { createCloudAbuseGuard } = await import("./abuse-guard.js");
    const sentCloud: unknown[] = [];
    const loggedCloud: { message: string; fields?: Record<string, unknown> }[] = [];
    let currentTime = new Date("2026-12-13T10:00:00.000Z");

    const cloudApp = createApp(
      { version: "1.0.0", trustProxyHops: 0 },
      {
        secrets: { get: async () => SECRET },
        queue: { send: async (job) => void sentCloud.push(job) },
        allowedOrgs: [],
        cloudInstallations: true,
        abuseGuard: createCloudAbuseGuard({
          ratePerMin: 2,
          blockedInstallationIds: [777],
          blockedAccountLogins: ["spam-actor"],
          maxInstallReposPerEvent: 2,
        }),
        log: (message, fields) => {
          loggedCloud.push({ message, ...(fields === undefined ? {} : { fields }) });
        },
        now: () => currentTime,
      },
    );

    const prFor = (installationId: number, login: string) =>
      JSON.stringify({
        action: "opened",
        installation: { id: installationId },
        repository: { full_name: `${login}/repo`, owner: { login } },
        pull_request: {
          number: 1,
          head: { sha: "6dcb09b5b57875f334f61aebed695e2e4193db5e" },
          updated_at: "2026-12-13T10:00:00Z",
          draft: false,
          labels: [],
        },
        sender: { login: "human-dev", id: 1, type: "User" },
      });

    // Blocked installation ID -> 403 + GatewaySpamInstallBlocked EMF, never enqueued.
    const blockedIdRes = await deliver(cloudApp, prFor(777, "legit-org"), {
      delivery: "d-blocked-id",
    });
    expect(blockedIdRes.status).toBe(403);
    expect(blockedIdRes.body).toMatchObject({ ignored: "blocked_installation" });

    // Blocked account login (case-insensitive) -> 403 + GatewaySpamInstallBlocked EMF.
    const blockedLoginRes = await deliver(cloudApp, prFor(100, "Spam-Actor"), {
      delivery: "d-blocked-login",
    });
    expect(blockedLoginRes.status).toBe(403);
    expect(blockedLoginRes.body).toMatchObject({ ignored: "blocked_account" });

    // Excessive installation repo count -> 403 + GatewaySpamInstallBlocked EMF.
    const oversizedInstall = JSON.stringify({
      action: "created",
      installation: { id: 101, account: { id: 5, login: "huge-spam", type: "Organization" } },
      repositories: [
        { id: 1, full_name: "huge-spam/r1" },
        { id: 2, full_name: "huge-spam/r2" },
        { id: 3, full_name: "huge-spam/r3" },
      ],
    });
    const oversizedRes = await deliver(cloudApp, oversizedInstall, {
      event: "installation",
      delivery: "d-oversized",
    });
    expect(oversizedRes.status).toBe(403);
    expect(oversizedRes.body).toMatchObject({ ignored: "excessive_installation_repos" });

    // Rate limit: 2 allowed per minute for installation 200, 3rd returns 429 with Retry-After.
    expect((await deliver(cloudApp, prFor(200, "ok-org"), { delivery: "d-1" })).status).toBe(202);
    expect((await deliver(cloudApp, prFor(200, "ok-org"), { delivery: "d-2" })).status).toBe(202);
    currentTime = new Date("2026-12-13T10:00:15.000Z");
    const rateLimitedRes = await deliver(cloudApp, prFor(200, "ok-org"), { delivery: "d-3" });
    expect(rateLimitedRes.status).toBe(429);
    expect(rateLimitedRes.headers["retry-after"]).toBe("45");
    expect(rateLimitedRes.body).toMatchObject({ retryAfterSeconds: 45 });

    expect(sentCloud).toHaveLength(2);
    expect(
      loggedCloud.filter(
        (entry) =>
          entry.fields?.GatewaySpamInstallBlocked === 1 && entry.fields?.Scope === "abuse_guard",
      ),
    ).toHaveLength(3);
    expect(
      loggedCloud.filter(
        (entry) =>
          entry.fields?.GatewayInstallationRateLimited === 1 &&
          entry.fields?.Scope === "abuse_guard",
      ),
    ).toHaveLength(1);

    // Self-hosted (cloudInstallations omitted/false) ignores Cloud abuse guard completely.
    const sentSelfHosted: unknown[] = [];
    const selfHostedApp = createApp(
      { version: "1.0.0", trustProxyHops: 0 },
      {
        secrets: { get: async () => SECRET },
        queue: { send: async (job) => void sentSelfHosted.push(job) },
        allowedOrgs: ["ok-org"],
        abuseGuard: createCloudAbuseGuard({
          ratePerMin: 1,
          blockedAccountLogins: ["ok-org"],
        }),
      },
    );
    expect((await deliver(selfHostedApp, prFor(200, "ok-org"), { delivery: "sh-1" })).status).toBe(
      202,
    );
    expect((await deliver(selfHostedApp, prFor(200, "ok-org"), { delivery: "sh-2" })).status).toBe(
      202,
    );
    expect(sentSelfHosted).toHaveLength(2);
  });
});
