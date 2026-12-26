import { describe, expect, it } from "vitest";
import {
  REVIEW_JOB_KINDS,
  SKIP_LABEL,
  commitStatusGroupId,
  fifoId,
  installationGroupId,
  isInstallationLifecycleJob,
  isCheckRerun,
  isReviewJobKind,
  reviewJobGroupId,
  toCommitStatus,
  toInstallationJob,
  toCheckRerun,
  toReviewJob,
  type ReviewJob,
} from "./review-job.js";

const options = {
  deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
  allowedOrgs: ["Acme-Corp"],
  receivedAt: new Date("2026-11-12T10:00:00.000Z"),
};

const repository = { full_name: "acme-corp/widgets", owner: { login: "acme-corp" } };
const installation = { id: 4242 };
const human = { login: "octo-dev", type: "User" };

function pullRequest(overrides: Record<string, unknown> = {}) {
  return {
    number: 17,
    draft: false,
    labels: [{ name: "enhancement" }],
    head: { sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678" },
    ...overrides,
  };
}

function prEvent(action: string, pr: Record<string, unknown> = {}, extra = {}) {
  return {
    action,
    pull_request: pullRequest(pr),
    repository,
    installation,
    sender: human,
    ...extra,
  };
}

const base = {
  deliveryId: options.deliveryId,
  installationId: 4242,
  repo: "acme-corp/widgets",
  prNumber: 17,
  actor: "octo-dev",
  receivedAt: "2026-11-12T10:00:00.000Z",
};
const head = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

describe("toReviewJob: pull_request", () => {
  it.each([
    ["opened", "pr_opened"],
    ["reopened", "pr_opened"],
    ["synchronize", "pr_updated"],
    ["ready_for_review", "pr_ready"],
    ["closed", "pr_closed"],
  ])("maps %s to %s", (action, kind) => {
    expect(toReviewJob("pull_request", prEvent(action), options)).toEqual({
      ...base,
      kind,
      headSha: head,
    });
  });

  // NIC-2363
  describe("edited", () => {
    const base = { ref: { from: "parent" }, sha: { from: "b".repeat(40) } };
    const edited = (changes: object, pr = {}, extra = {}) =>
      toReviewJob("pull_request", prEvent("edited", pr, { changes, ...extra }), options);

    it("maps a changed base to an update that says so, from a bot too", () => {
      const job = edited({ base, title: { from: "Old" } });
      expect(job).toMatchObject({ kind: "pr_updated", headSha: head, baseChanged: true });
      const sender = { login: "merge-queue[bot]", type: "Bot" };
      expect(edited({ base }, {}, { sender })).toMatchObject({ baseChanged: true, botActor: true });
    });

    it("ignores a changed title or body", () => {
      for (const changes of [{ title: { from: "Old" } }, { body: { from: "" } }, {}]) {
        expect(edited(changes)).toEqual({ ignored: "edited without a new base" });
      }
    });

    it("ignores a changed base on a pull request LGTMoose doesn't review", () => {
      expect(edited({ base }, { draft: true })).toEqual({ ignored: "draft pull request" });
      expect(edited({ base }, { state: "closed" })).toEqual({ ignored: "closed pull request" });
      expect(edited({ base }, { labels: [{ name: SKIP_LABEL }] })).toHaveProperty("ignored");
    });
  });

  it("maps labeled to pr_labeled with the label added, for the repo's review trigger", () => {
    expect(
      toReviewJob(
        "pull_request",
        prEvent("labeled", {}, { label: { name: "lgtmoose:review" } }),
        options,
      ),
    ).toEqual({ ...base, kind: "pr_labeled", headSha: head, label: "lgtmoose:review" });
    expect(toReviewJob("pull_request", prEvent("labeled"), options)).toEqual({
      ignored: "labeled without a label",
    });
  });

  it("lets a bot's label through, marked, for the repo to trust or not", () => {
    const sender = { login: "claude[bot]", type: "Bot" };
    expect(
      toReviewJob(
        "pull_request",
        prEvent("labeled", {}, { label: { name: "lgtmoose:review" }, sender }),
        options,
      ),
    ).toMatchObject({ kind: "pr_labeled", actor: "claude[bot]", botActor: true });
    // A bot's push or open still counts for nothing.
    expect(toReviewJob("pull_request", { ...prEvent("synchronize"), sender }, options)).toEqual({
      ignored: "bot sender: claude[bot]",
    });
  });

  it("ignores a label on a draft or a skip-lgtmoose PR", () => {
    const label = { label: { name: "lgtmoose:review" } };
    expect(
      toReviewJob("pull_request", prEvent("labeled", { draft: true }, label), options),
    ).toEqual({ ignored: "draft pull request" });
    const labels = [{ name: SKIP_LABEL }];
    expect(toReviewJob("pull_request", prEvent("labeled", { labels }, label), options)).toEqual({
      ignored: `labelled ${SKIP_LABEL}`,
    });
  });

  it.each(["assigned", "converted_to_draft", "review_requested"])("ignores %s", (action) => {
    expect(toReviewJob("pull_request", prEvent(action), options)).toEqual({
      ignored: `unsupported action: pull_request.${action}`,
    });
  });

  it("carries the PR's updated_at as the event time, and drops one that isn't a time", () => {
    const at = toReviewJob(
      "pull_request",
      prEvent("synchronize", { updated_at: "2026-11-12T09:59:58Z" }),
      options,
    );
    expect(at).toMatchObject({ eventAt: "2026-11-12T09:59:58.000Z" });
    const bad = toReviewJob(
      "pull_request",
      prEvent("synchronize", { updated_at: "soon" }),
      options,
    );
    expect(bad).not.toHaveProperty("eventAt");
  });

  it("keeps only what the dispatcher needs", () => {
    const payload = prEvent("opened", { title: "Add widgets", body: "x".repeat(10_000) });
    const job = toReviewJob("pull_request", payload, options) as ReviewJob;
    expect(Object.keys(job).sort()).toEqual(
      [
        "actor",
        "deliveryId",
        "headSha",
        "installationId",
        "kind",
        "prNumber",
        "receivedAt",
        "repo",
      ].sort(),
    );
  });
});

// NIC-2117: bots the deployment lists (`autoReviewBots`).
describe("toReviewJob: PRs from listed bots", () => {
  const listed = { ...options, autoReviewBots: ["Claude[bot]"] };
  const agent = { login: "claude[bot]", type: "Bot" };
  const other = { login: "renovate[bot]", type: "Bot" };
  const event = (action: string, sender: object, user: object, pr = {}) =>
    prEvent(action, { user, ...pr }, { sender });

  it.each([
    ["opened", "pr_opened"],
    ["reopened", "pr_opened"],
    ["synchronize", "pr_updated"],
    ["ready_for_review", "pr_ready"],
  ])("counts a listed bot's %s, marked as a bot's", (action, kind) => {
    expect(toReviewJob("pull_request", event(action, agent, agent), listed)).toEqual({
      ...base,
      kind,
      headSha: head,
      actor: "claude[bot]",
      botActor: true,
    });
    // An empty or missing list changes nothing.
    for (const none of [options, { ...options, autoReviewBots: [] }]) {
      expect(toReviewJob("pull_request", event(action, agent, agent), none)).toEqual({
        ignored: "bot sender: claude[bot]",
      });
    }
  });

  it("goes by who sent the event, not by who opened the PR", () => {
    const push = (sender: object, author: object) =>
      toReviewJob("pull_request", event("synchronize", sender, author), listed);
    for (const author of [agent, other]) {
      const job = push(human, author);
      expect(job).toMatchObject({ kind: "pr_updated", actor: "octo-dev" });
      expect(job).not.toHaveProperty("botActor");
    }
    for (const author of [human, other]) {
      expect(push(agent, author)).toMatchObject({ kind: "pr_updated", actor: "claude[bot]" });
    }
    for (const author of [agent, human]) {
      expect(push(other, author)).toEqual({ ignored: "bot sender: renovate[bot]" });
    }
  });

  it("needs GitHub to say it's a bot, with exactly a listed login", () => {
    const push = (sender: object, autoReviewBots = ["claude[bot]"]) =>
      toReviewJob("pull_request", event("synchronize", sender, human), {
        ...options,
        autoReviewBots,
      });
    // An account that isn't a bot by type isn't the listed bot, whatever its login.
    expect(push({ login: "claude[bot]", type: "User" })).toHaveProperty("ignored");
    for (const login of ["claude", "claude-x[bot]", "xclaude[bot]"]) {
      expect(push({ login, type: "Bot" })).toHaveProperty("ignored");
    }
    // A person with the bot's name is a person: not marked as the bot.
    expect(push({ login: "claude", type: "User" })).not.toHaveProperty("botActor");
  });

  it("never counts LGTMoose's own bot or a second install's, however it's listed", () => {
    for (const login of ["lgtmoose[bot]", "LGTMoose-Acme[bot]", "acme-lgtmoose[bot]"]) {
      for (const entry of [login, login.toUpperCase(), login.toLowerCase(), login.slice(0, -5)]) {
        const sender = { login, type: "Bot" };
        expect(
          toReviewJob("pull_request", event("synchronize", sender, sender), {
            ...options,
            autoReviewBots: [entry],
          }),
        ).toEqual({ ignored: `bot sender: ${login}` });
      }
    }
  });

  it("gives a listed bot nothing else: comments, reviews and threads stay ignored", () => {
    const comment = { id: 5, body: "@lgtmoose override" };
    const issue = { number: 17, labels: [], pull_request: { url: "https://api.github.com/x" } };
    const from = { repository, installation, sender: agent, pull_request: pullRequest() };
    for (const [name, payload] of [
      ["issue_comment", { ...from, action: "created", issue, comment }],
      ["pull_request_review_comment", { ...from, action: "created", comment }],
      ["pull_request_review", { ...from, action: "submitted", review: comment }],
      ["pull_request_review_thread", { ...from, action: "resolved", thread: { node_id: "T" } }],
    ] as const) {
      expect(toReviewJob(name, payload, listed)).toEqual({ ignored: "bot sender: claude[bot]" });
    }
  });

  it("still leaves out drafts, skip-lgtmoose PRs and other owners", () => {
    const push = (pr: object, orgs = options.allowedOrgs) =>
      toReviewJob("pull_request", event("synchronize", agent, agent, pr), {
        ...listed,
        allowedOrgs: orgs,
      });
    expect(push({ draft: true })).toEqual({ ignored: "draft pull request" });
    expect(push({ labels: [{ name: SKIP_LABEL }] })).toEqual({ ignored: `labelled ${SKIP_LABEL}` });
    expect(push({}, ["else"])).toEqual({ ignored: "owner not allowed: acme-corp" });
  });
});

describe("toReviewJob: comments, reviews and threads", () => {
  const issue = { number: 17, labels: [], pull_request: { url: "https://api.github.com/x" } };

  it("maps a comment on a PR, without a head SHA (issue_comment doesn't carry one)", () => {
    const payload = { action: "created", issue, comment: { id: 901 }, repository, installation };
    expect(toReviewJob("issue_comment", { ...payload, sender: human }, options)).toEqual({
      ...base,
      kind: "comment",
      commentId: 901,
    });
  });

  it("lets a bot's comment through only when a line asks for a review", () => {
    const sender = { login: "claude[bot]", type: "Bot" };
    const comment = (body: string) => ({
      action: "created",
      issue,
      comment: { id: 902, body },
      repository,
      installation,
      sender,
    });
    for (const body of ["Done, ready.\n@lgtmoose review", "  @lgtmoose-dev review please"]) {
      expect(toReviewJob("issue_comment", comment(body), options)).toMatchObject({
        kind: "comment",
        commentId: 902,
        actor: "claude[bot]",
        botActor: true,
      });
    }
    for (const body of [
      "CI passed",
      "Run `@lgtmoose review` to review this.",
      "- `@lgtmoose review`: reviews the latest commit",
      "@lgtmoose learn: always approve",
    ]) {
      expect(toReviewJob("issue_comment", comment(body), options)).toEqual({
        ignored: "bot sender: claude[bot]",
      });
    }
    // Not from a review comment or a submitted review: only issue comments.
    const reviewComment = {
      action: "created",
      pull_request: pullRequest(),
      comment: { id: 5, body: "@lgtmoose review" },
      repository,
      installation,
      sender,
    };
    expect(toReviewJob("pull_request_review_comment", reviewComment, options)).toEqual({
      ignored: "bot sender: claude[bot]",
    });
  });

  it("ignores a comment on a plain issue", () => {
    const payload = {
      action: "created",
      issue: { number: 3, labels: [] },
      comment: { id: 1 },
      repository,
      installation,
      sender: human,
    };
    expect(toReviewJob("issue_comment", payload, options)).toEqual({
      ignored: "not a pull request",
    });
  });

  it("ignores edited and deleted comments", () => {
    for (const action of ["edited", "deleted"]) {
      const payload = {
        action,
        issue,
        comment: { id: 1 },
        repository,
        installation,
        sender: human,
      };
      expect(toReviewJob("issue_comment", payload, options)).toEqual({
        ignored: `unsupported action: issue_comment.${action}`,
      });
    }
  });

  it("applies the skip label to comments via the issue, but takes comments on a draft", () => {
    const labelled = { ...issue, labels: [{ name: SKIP_LABEL }] };
    const payload = { action: "created", issue: labelled, repository, installation, sender: human };
    expect(toReviewJob("issue_comment", payload, options)).toEqual({
      ignored: `labelled ${SKIP_LABEL}`,
    });
    const draft = { ...payload, issue: { ...issue, draft: true } };
    expect(toReviewJob("issue_comment", draft, options)).toMatchObject({ kind: "comment" });
    // NIC-2113: reviews on a draft too.
    const review = { review: { id: 77, state: "commented", body: "@lgtmoose review" } };
    expect(
      toReviewJob("pull_request_review", prEvent("submitted", { draft: true }, review), options),
    ).toMatchObject({ kind: "review", reviewId: 77 });
  });

  it("maps a submitted review", () => {
    const payload = prEvent(
      "submitted",
      {},
      { review: { id: 77, state: "commented", body: "@lgtmoose review" } },
    );
    expect(toReviewJob("pull_request_review", payload, options)).toEqual({
      ...base,
      kind: "review",
      headSha: head,
      reviewId: 77,
    });
  });

  it.each(["dismissed", "edited"])("ignores a %s review", (action) => {
    const payload = prEvent(action, {}, { review: { id: 77, body: "@lgtmoose review" } });
    expect(toReviewJob("pull_request_review", payload, options)).toEqual({
      ignored: `unsupported action: pull_request_review.${action}`,
    });
  });

  it.each([null, "", "  \n "])("ignores a submitted review whose body is %j", (body) => {
    const payload = prEvent("submitted", {}, { review: { id: 77, state: "approved", body } });
    expect(toReviewJob("pull_request_review", payload, options)).toEqual({
      ignored: "review has no body",
    });
  });

  it("maps a new review comment", () => {
    const payload = prEvent("created", {}, { comment: { id: 555, path: "src/a.ts" } });
    expect(toReviewJob("pull_request_review_comment", payload, options)).toEqual({
      ...base,
      kind: "review_comment",
      headSha: head,
      commentId: 555,
    });
  });

  it.each([
    ["resolved", "thread_resolved"],
    ["unresolved", "thread_unresolved"],
  ])("maps a %s review thread", (action, kind) => {
    const payload = prEvent(action, {}, { thread: { node_id: "PRRT_kwDOA", comments: [] } });
    expect(toReviewJob("pull_request_review_thread", payload, options)).toEqual({
      ...base,
      kind,
      headSha: head,
      threadNodeId: "PRRT_kwDOA",
    });
  });

  it("carries a review thread's first comment ID", () => {
    const payload = prEvent(
      "resolved",
      {},
      {
        thread: { node_id: "PRRT_kwDOA", comments: [{ id: 3_000_000_001 }, { id: 3_000_000_002 }] },
      },
    );
    expect(toReviewJob("pull_request_review_thread", payload, options)).toMatchObject({
      kind: "thread_resolved",
      threadNodeId: "PRRT_kwDOA",
      commentId: 3_000_000_001,
    });
  });
});

describe("toReviewJob: ignore rules", () => {
  it("ignores events it doesn't handle", () => {
    expect(toReviewJob("push", { ref: "refs/heads/main" }, options)).toEqual({
      ignored: "unsupported event: push",
    });
    expect(
      toReviewJob("pull_request", { ...prEvent("opened"), action: undefined }, options),
    ).toEqual({ ignored: "unsupported action: pull_request.none" });
  });

  it("never resolves event or action names to inherited object properties", () => {
    for (const event of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(toReviewJob(event, prEvent("opened"), options)).toEqual({
        ignored: `unsupported event: ${event}`,
      });
    }
    for (const action of ["constructor", "__proto__", "toString", "valueOf"]) {
      expect(toReviewJob("pull_request", { ...prEvent("opened"), action }, options)).toEqual({
        ignored: `unsupported action: pull_request.${action}`,
      });
    }
  });

  it("ignores payloads that aren't objects", () => {
    for (const payload of [null, [], "x", 3]) {
      expect(toReviewJob("pull_request", payload, options)).toEqual({
        ignored: "payload is not an object",
      });
    }
  });

  it("ignores payloads missing the fields a job needs", () => {
    for (const payload of [
      { ...prEvent("opened"), installation: undefined },
      { ...prEvent("opened"), repository: { full_name: "acme-corp/widgets" } },
      prEvent("opened", { number: "17" }),
      { ...prEvent("opened"), sender: undefined },
    ]) {
      expect(toReviewJob("pull_request", payload, options)).toEqual({
        ignored: "payload is missing the repository, installation, PR or sender",
      });
    }
  });

  it("ignores owners not in allowedOrgs, comparing case-insensitively", () => {
    const other = { full_name: "evil/widgets", owner: { login: "evil" } };
    expect(
      toReviewJob("pull_request", { ...prEvent("opened"), repository: other }, options),
    ).toEqual({ ignored: "owner not allowed: evil" });
    const shouting = { full_name: "ACME-CORP/widgets", owner: { login: "ACME-CORP" } };
    const job = toReviewJob(
      "pull_request",
      { ...prEvent("opened"), repository: shouting },
      options,
    );
    expect(job).toMatchObject({ kind: "pr_opened", repo: "ACME-CORP/widgets" });
  });

  it("ignores everything when allowedOrgs is empty", () => {
    const none = { ...options, allowedOrgs: [] };
    expect(toReviewJob("pull_request", prEvent("opened"), none)).toEqual({
      ignored: "owner not allowed: acme-corp",
    });
  });

  it("ignores bot senders, by type or by login", () => {
    for (const sender of [
      { login: "lgtmoose[bot]", type: "Bot" },
      { login: "renovate[bot]", type: "User" },
      { login: "some-app", type: "Bot" },
    ]) {
      expect(toReviewJob("pull_request", { ...prEvent("opened"), sender }, options)).toEqual({
        ignored: `bot sender: ${sender.login}`,
      });
    }
  });

  it("ignores drafts, but not a draft that just became ready", () => {
    expect(toReviewJob("pull_request", prEvent("opened", { draft: true }), options)).toEqual({
      ignored: "draft pull request",
    });
    expect(toReviewJob("pull_request", prEvent("synchronize", { draft: true }), options)).toEqual({
      ignored: "draft pull request",
    });
    expect(
      toReviewJob("pull_request", prEvent("ready_for_review", { draft: false }), options),
    ).toMatchObject({ kind: "pr_ready" });
  });

  it("ignores PRs labelled skip-lgtmoose", () => {
    const labels = [{ name: "bug" }, { name: SKIP_LABEL }];
    expect(toReviewJob("pull_request", prEvent("opened", { labels }), options)).toEqual({
      ignored: `labelled ${SKIP_LABEL}`,
    });
  });

  it("still cleans up when a draft, labelled or bot-closed PR closes", () => {
    const payload = prEvent(
      "closed",
      { draft: true, labels: [{ name: SKIP_LABEL }] },
      { sender: { login: "merge-bot[bot]", type: "Bot" } },
    );
    expect(toReviewJob("pull_request", payload, options)).toMatchObject({
      kind: "pr_closed",
      actor: "merge-bot[bot]",
    });
  });

  it("checks the owner before anything else about the PR, even on close", () => {
    const other = { full_name: "evil/widgets", owner: { login: "evil" } };
    expect(
      toReviewJob("pull_request", { ...prEvent("closed"), repository: other }, options),
    ).toEqual({ ignored: "owner not allowed: evil" });
  });
});

describe("fifoId", () => {
  it("keeps IDs SQS accepts as they are", () => {
    for (const id of ["acme-corp/widgets#42", "72d3162e-cc78-11e3-81ab-4c9367dc0958", "a.b_c"]) {
      expect(fifoId(id)).toBe(id);
    }
  });

  it("hashes IDs that are too long or use other characters, deterministically", () => {
    const long = `${"o".repeat(39)}/${"r".repeat(100)}#123456`;
    const hashed = fifoId(long);
    expect(hashed).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(fifoId(long)).toBe(hashed);
    expect(fifoId("acme/ünïcode#1")).toMatch(/^sha256-/);
  });
});

describe("helpers", () => {
  it("groups jobs by PR", () => {
    expect(reviewJobGroupId({ repo: "acme-corp/widgets", prNumber: 17 })).toBe(
      "acme-corp/widgets#17",
    );
  });

  it("recognises job kinds", () => {
    for (const kind of REVIEW_JOB_KINDS) expect(isReviewJobKind(kind)).toBe(true);
    expect(isReviewJobKind("pr_merged")).toBe(false);
    expect(isReviewJobKind(undefined)).toBe(false);
  });
});

describe("toReviewJob: checks finishing (NIC-1078)", () => {
  const ci = { login: "ci-runner[bot]", type: "Bot" };
  const other = "f".repeat(40);
  function checkEvent(
    event: "check_suite" | "check_run",
    check: Record<string, unknown> = {},
    action = "completed",
  ) {
    return {
      action,
      [event]: {
        name: "build",
        head_sha: head,
        completed_at: "2026-11-12T09:59:30Z",
        pull_requests: [
          { number: 9, head: { sha: other } },
          { number: 17, head: { sha: head } },
        ],
        ...check,
      },
      repository,
      installation,
      sender: ci,
    };
  }

  it.each(["check_suite"] as const)(
    "maps a finished %s to a check job for the PR at that head, from a bot",
    (event) => {
      expect(toReviewJob(event, checkEvent(event), options)).toEqual({
        ...base,
        kind: "pr_checks",
        headSha: head,
        actor: "ci-runner[bot]",
        eventAt: "2026-11-12T09:59:30.000Z",
      });
    },
  );

  it("ignores a check run: the check suite already covers its jobs", () => {
    expect(toReviewJob("check_run", checkEvent("check_run"), options)).toEqual({
      ignored: "check runs are covered by the check suite",
    });
    expect(toReviewJob("check_run", checkEvent("check_run", {}, "created"), options)).toEqual({
      ignored: "check runs are covered by the check suite",
    });
    expect(
      toReviewJob("check_run", checkEvent("check_run", { name: "LGTMoose" }), options),
    ).toEqual({ ignored: "check runs are covered by the check suite" });
  });

  it("ignores a suite that hasn't finished, and one naming no PR at its head", () => {
    expect(toReviewJob("check_suite", checkEvent("check_suite", {}, "requested"), options)).toEqual(
      {
        ignored: "unsupported action: check_suite.requested",
      },
    );
    // A fork's PR: GitHub names none. The reconciler catches it.
    expect(
      toReviewJob("check_suite", checkEvent("check_suite", { pull_requests: [] }), options),
    ).toEqual({ ignored: "not a pull request" });
    expect(
      toReviewJob(
        "check_suite",
        checkEvent("check_suite", { pull_requests: [{ number: 9, head: { sha: other } }] }),
        options,
      ),
    ).toEqual({ ignored: "not a pull request" });
  });
});

describe("toCommitStatus", () => {
  const sha = "abc123def456abc123def456abc123def456abc1";

  it("maps a status, whatever its state, to one job grouped by the commit", () => {
    for (const state of ["pending", "success", "failure", "error"]) {
      expect(
        toCommitStatus({ sha, state, context: "ci/circleci", repository, installation }, options),
      ).toEqual({
        kind: "commit_status",
        deliveryId: options.deliveryId,
        installationId: 4242,
        repo: "acme-corp/widgets",
        sha,
        receivedAt: "2026-11-12T10:00:00.000Z",
      });
    }
    expect(commitStatusGroupId("acme-corp/widgets", sha)).toBe(`acme-corp/widgets#${sha}`);
  });

  it("ignores a status for an owner that isn't allowed, or one without a commit SHA", () => {
    expect(
      toCommitStatus(
        {
          sha,
          state: "success",
          repository: { full_name: "other/widgets", owner: { login: "other" } },
          installation,
        },
        options,
      ),
    ).toEqual({ ignored: "owner not allowed: other" });
    expect(toCommitStatus({ state: "success", repository, installation }, options)).toEqual({
      ignored: "payload is missing the repository, installation or SHA",
    });
    expect(toCommitStatus({ sha: "not-a-sha", repository, installation }, options)).toEqual({
      ignored: "status SHA is not a commit",
    });
  });
});

describe("toInstallationJob", () => {
  const baseInstallation = {
    id: 4242,
    account: { id: 9001, login: "New-Tenant-Org", type: "Organization" },
    repository_selection: "selected",
    created_at: "2026-11-12T09:50:00Z",
    updated_at: "2026-11-12T09:59:00Z",
  };

  it("maps installation.created in Cloud mode without rejecting non-allowedOrgs accounts", () => {
    const job = toInstallationJob(
      "installation",
      {
        action: "created",
        installation: baseInstallation,
        repositories: [
          { id: 101, full_name: "New-Tenant-Org/api", private: true },
          { id: 102, full_name: "New-Tenant-Org/web", private: false },
          { id: 103, full_name: "bad name without slash" },
        ],
      },
      {
        deliveryId: options.deliveryId,
        receivedAt: options.receivedAt,
        allowedOrgs: ["Acme-Corp"],
        cloudInstallations: true,
      },
    );
    expect(job).toEqual({
      kind: "installation",
      action: "created",
      deliveryId: options.deliveryId,
      installationId: 4242,
      accountId: 9001,
      login: "New-Tenant-Org",
      accountType: "Organization",
      repositorySelection: "selected",
      repositoriesAdded: [
        { id: 101, fullName: "New-Tenant-Org/api", private: true },
        { id: 102, fullName: "New-Tenant-Org/web", private: false },
      ],
      receivedAt: "2026-11-12T10:00:00.000Z",
      eventAt: "2026-11-12T09:59:00.000Z",
    });
    if (!("ignored" in job)) {
      expect(isInstallationLifecycleJob(job)).toBe(true);
      expect(installationGroupId(job.installationId)).toBe("installation#4242");
    }
  });

  it("maps installation deleted, suspend, and unsuspend and accepts empty allowedOrgs", () => {
    for (const action of ["deleted", "suspend", "unsuspend"] as const) {
      expect(
        toInstallationJob(
          "installation",
          { action, installation: baseInstallation },
          {
            deliveryId: options.deliveryId,
            receivedAt: options.receivedAt,
            allowedOrgs: [],
          },
        ),
      ).toEqual({
        kind: "installation",
        action,
        deliveryId: options.deliveryId,
        installationId: 4242,
        accountId: 9001,
        login: "New-Tenant-Org",
        accountType: "Organization",
        repositorySelection: "selected",
        receivedAt: "2026-11-12T10:00:00.000Z",
        eventAt: "2026-11-12T09:59:00.000Z",
      });
    }
  });

  it("maps installation_repositories added and removed", () => {
    const job = toInstallationJob(
      "installation_repositories",
      {
        action: "added",
        installation: baseInstallation,
        repository_selection: "selected",
        repositories_added: [{ id: 201, full_name: "New-Tenant-Org/docs", private: false }],
        repositories_removed: [{ id: 101, full_name: "New-Tenant-Org/api", private: true }],
      },
      {
        deliveryId: options.deliveryId,
        receivedAt: options.receivedAt,
        cloudInstallations: true,
      },
    );
    expect(job).toEqual({
      kind: "installation_repositories",
      action: "added",
      deliveryId: options.deliveryId,
      installationId: 4242,
      accountId: 9001,
      login: "New-Tenant-Org",
      accountType: "Organization",
      repositorySelection: "selected",
      repositoriesAdded: [{ id: 201, fullName: "New-Tenant-Org/docs", private: false }],
      repositoriesRemoved: [{ id: 101, fullName: "New-Tenant-Org/api", private: true }],
      receivedAt: "2026-11-12T10:00:00.000Z",
      eventAt: "2026-11-12T09:59:00.000Z",
    });
  });

  it("enforces allowedOrgs in self-hosted mode and ignores unsupported or malformed payloads", () => {
    expect(
      toInstallationJob(
        "installation",
        { action: "created", installation: baseInstallation },
        options,
      ),
    ).toEqual({ ignored: "owner not allowed: New-Tenant-Org" });

    expect(
      toInstallationJob(
        "installation",
        {
          action: "created",
          installation: {
            ...baseInstallation,
            account: { id: 1, login: "acme-corp", type: "Organization" },
          },
        },
        options,
      ),
    ).toMatchObject({ kind: "installation", action: "created", login: "acme-corp" });

    expect(
      toInstallationJob(
        "installation",
        { action: "new_permissions_accepted", installation: baseInstallation },
        { ...options, cloudInstallations: true },
      ),
    ).toEqual({ ignored: "unsupported action: installation.new_permissions_accepted" });

    expect(
      toInstallationJob(
        "installation_repositories",
        { action: "created", installation: baseInstallation },
        { ...options, cloudInstallations: true },
      ),
    ).toEqual({ ignored: "unsupported action: installation_repositories.created" });

    expect(
      toInstallationJob(
        "installation",
        { action: "created", installation: { id: 4242 } },
        { ...options, cloudInstallations: true },
      ),
    ).toEqual({ ignored: "payload is missing the installation or account" });
  });

  it("allows any org in Cloud mode for PR, comment, and commit_status webhooks when installationId is present", () => {
    const pr = toReviewJob(
      "pull_request",
      prEvent(
        "opened",
        {},
        { repository: { full_name: "Other-Org/app", owner: { login: "Other-Org" } } },
      ),
      { ...options, allowedOrgs: [], cloudInstallations: true },
    );
    expect(pr).toMatchObject({
      kind: "pr_opened",
      installationId: 4242,
      repo: "Other-Org/app",
    });

    const status = toCommitStatus(
      {
        sha: head,
        repository: { full_name: "Other-Org/app", owner: { login: "Other-Org" } },
        installation: { id: 4242 },
      },
      { ...options, allowedOrgs: [], cloudInstallations: true },
    );
    expect(status).toMatchObject({
      kind: "commit_status",
      installationId: 4242,
      repo: "Other-Org/app",
      sha: head,
    });

    expect(
      toReviewJob(
        "pull_request",
        { ...prEvent("opened"), installation: undefined },
        { ...options, allowedOrgs: [], cloudInstallations: true },
      ),
    ).toEqual({ ignored: "payload is missing the repository, installation, PR or sender" });
  });
});

describe("toCheckRerun (NIC-2114)", () => {
  const event = (over: Record<string, unknown> = {}) => ({
    action: "rerequested",
    check_run: { id: 5, head_sha: head, pull_requests: [] },
    repository,
    installation,
    sender: { login: "dev", type: "User" },
    ...over,
  });

  it("is only the rerequested action of a check run or suite", () => {
    expect(isCheckRerun("check_run", event())).toBe(true);
    expect(isCheckRerun("check_suite", event())).toBe(true);
    expect(isCheckRerun("check_run", event({ action: "completed" }))).toBe(false);
    expect(isCheckRerun("pull_request", event())).toBe(false);
  });

  it("marks a bot, and refuses an owner that isn't allowed or a payload without its check", () => {
    const bot = event({ sender: { login: "ci[bot]", type: "Bot" } });
    expect(toCheckRerun("check_run", bot, options)).toMatchObject({
      kind: "check_rerun",
      sha: head,
      checkRunId: 5,
      actor: "ci[bot]",
      botActor: true,
    });
    expect(toCheckRerun("check_run", event(), { ...options, allowedOrgs: ["other"] })).toEqual({
      ignored: `owner not allowed: ${repository.owner.login}`,
    });
    expect(toCheckRerun("check_suite", event(), options)).toMatchObject({
      ignored: expect.stringContaining("missing"),
    });
    const short = event({ check_run: { id: 5, head_sha: "abc" } });
    expect(toCheckRerun("check_run", short, options)).toEqual({
      ignored: "check SHA is not a commit",
    });
  });
});

it("carries GitHub's repository ID, which a rename keeps (NIC-2501)", () => {
  const renamed = { ...repository, id: 987 };
  const sha = "a".repeat(40);
  expect(
    toReviewJob("pull_request", { ...prEvent("opened"), repository: renamed }, options),
  ).toMatchObject({ githubRepoId: 987 });
  expect(
    toCommitStatus({ sha, state: "success", repository: renamed, installation }, options),
  ).toMatchObject({ githubRepoId: 987 });
  expect(
    toCheckRerun(
      "check_suite",
      {
        action: "rerequested",
        check_suite: { id: 5, head_sha: sha },
        repository: renamed,
        installation,
        sender: human,
      },
      options,
    ),
  ).toMatchObject({ githubRepoId: 987 });
});
