import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_DECLINE_REASON, agentFindingsMarkdown as cliMarkdown } from "@lgtmoose/core";
import {
  agentFindingsMarkdown as browserMarkdown,
  blockerText,
  type AgentFinding,
} from "@lgtmoose/core/agent-markdown";
import { MAX_RETURN_LENGTH } from "@lgtmoose/config/browser";
import { describe, expect, it } from "vitest";
import {
  accountDetails,
  accountState,
  accountsFullText,
  ownCardMode,
  storedStatus,
  until,
  DECLINE_REASON_LIMIT,
  MAX_PR_NUMBER,
  SETTINGS_SECTIONS,
  answerRefusal,
  answerState,
  authLabel,
  count,
  declineReasonProblem,
  ago,
  duration,
  expiryLabel,
  findingsQuery,
  lastUseLabel,
  legacyHashToPath,
  NOT_HERE,
  runsOnLabel,
  refillAfter,
  removeConfirmText,
  revokeAdvice,
  sameView,
  tokenChangeMessage,
  tokenInputAttributes,
  tokenRefusal,
  tokenSubmission,
  learningRefusal,
  money,
  percent,
  parseRoute,
  pullRequestUrl,
  reviewCommentUrl,
  routePath,
  runProvidersLabel,
  safeRootPath,
  listValue,
  settingSource,
  settingValue,
  severityLabel,
  signInHref,
  signInMessage,
} from "./format.js";

describe("routes", () => {
  it("reads the page and repository from clean paths and legacy hashes", () => {
    expect(parseRoute("/findings?repo=acme/api")).toEqual({ page: "findings", repo: "acme/api" });
    expect(parseRoute("#/findings?repo=acme/api")).toEqual({ page: "findings", repo: "acme/api" });
    expect(parseRoute("/runs")).toEqual({ page: "runs", repo: undefined });
    expect(parseRoute("/welcome")).toEqual({ page: "welcome" });
    expect(parseRoute("/welcome/")).toEqual({ page: "welcome" });
    expect(parseRoute("/signed-out?error=not-member")).toEqual({
      page: "signed-out",
      error: "not-member",
    });
    // Root path is the Overview (NIC-1502); an unknown path defaults to Repositories.
    expect(parseRoute("")).toEqual({ page: "overview" });
    expect(parseRoute("/")).toEqual({ page: "overview" });
    expect(parseRoute("#/")).toEqual({ page: "overview" });
    expect(parseRoute("/repos")).toEqual({ page: "repos" });
    expect(parseRoute("/repos?repo=acme/api&pr=7")).toEqual({ page: "repos", repo: "acme/api" });
    expect(parseRoute("/repos?repo=nope")).toEqual({ page: "repos" });
    expect(parseRoute("/whatever")).toEqual({ page: "repos" });
    expect(legacyHashToPath("#/welcome?x=1")).toBe("/welcome?x=1");
    expect(legacyHashToPath("#settings-byo")).toBeUndefined();
    expect(legacyHashToPath("")).toBeUndefined();
    expect(legacyHashToPath("#//evil.com")).toBeUndefined();
    expect(legacyHashToPath("#/\\evil.com")).toBeUndefined();
    expect(legacyHashToPath("#///evil.com")).toBeUndefined();
    expect(legacyHashToPath("#/\t/evil.com")).toBeUndefined();
    expect(safeRootPath("/welcome?x=1")).toBe("/welcome?x=1");
    expect(safeRootPath("//evil.com")).toBeUndefined();
    expect(safeRootPath("///")).toBeUndefined();
    expect(safeRootPath("/\\evil.com")).toBeUndefined();
    expect(safeRootPath("/\t/evil.com")).toBeUndefined();
    expect(safeRootPath("https://evil.com")).toBeUndefined();
    expect(signInHref("/welcome")).toBe("/api/auth/login?next=%2Fwelcome");
    expect(signInHref("#/welcome")).toBe("/api/auth/login?next=%23%2Fwelcome");
    expect(signInHref("/")).toBe("/api/auth/login");
  });

  it("signs in and returns to the address asked for, as one value (NIC-2716)", () => {
    const address = "/findings?repo=acme%2Fapi.js&pr=7&q=a+b%2Bc";
    const href = new URL(signInHref(address), "https://dashboard.invalid");
    expect(href.pathname).toBe("/api/auth/login");
    expect([...href.searchParams]).toEqual([["next", address]]);
    // A page address right at the limit, of characters that each encode to three, still fits what
    // CloudFront takes (8,192 bytes); one more is left out, so the button works (NIC-2716).
    const longest = "/findings?q=".padEnd(MAX_RETURN_LENGTH, "%");
    expect(signInHref(longest)).toContain("?next=%2Ffindings%3Fq%3D%25");
    expect(signInHref(longest).length).toBeGreaterThan(5900);
    expect(signInHref(longest).length).toBeLessThan(6100);
    expect(signInHref(`${longest}%`)).toBe("/api/auth/login");
    // After a failed sign-in or a sign-out there's nothing to return to.
    expect(signInHref("/signed-out?error=expired")).toBe("/api/auth/login");
  });

  it("reads the bootstrap page, and links to a source comment it builds itself", () => {
    expect(parseRoute("/bootstrap")).toEqual({ page: "bootstrap" });
    expect(routePath({ page: "bootstrap" })).toBe("/bootstrap");
    expect(reviewCommentUrl("acme/api", 7, 42, true)).toBe(
      "https://github.com/acme/api/pull/7#discussion_r42",
    );
    expect(reviewCommentUrl("acme/api", 7, 42, false)).toBe(
      "https://github.com/acme/api/pull/7#pullrequestreview-42",
    );
    expect(reviewCommentUrl("javascript:alert(1)", 7, 42, true)).toBeUndefined();
    expect(reviewCommentUrl("acme/api", 7, -1, true)).toBeUndefined();
  });

  it("drops a repository that isn't owner/name", () => {
    expect(parseRoute("/findings?repo=javascript:alert(1)")).toEqual({
      page: "findings",
      repo: undefined,
    });
    expect(parseRoute("/runs?repo=a/b/c")).toEqual({ page: "runs", repo: undefined });
  });

  it("reads the learnings status, usage and acceptance pages", () => {
    expect(parseRoute("/learnings")).toEqual({ page: "learnings", status: "pending" });
    expect(parseRoute("/learnings?status=retired")).toEqual({
      page: "learnings",
      status: "retired",
    });
    expect(parseRoute("/learnings?status=<x>")).toEqual({ page: "learnings", status: "pending" });
    expect(parseRoute("/usage")).toEqual({ page: "usage" });
    expect(parseRoute("/acceptance")).toEqual({ page: "acceptance" });
    expect(routePath({ page: "learnings", status: "pending" })).toBe("/learnings");
    expect(routePath({ page: "learnings", status: "active" })).toBe("/learnings?status=active");
    expect(routePath({ page: "usage" })).toBe("/usage");
  });

  it("writes routes back as clean root-relative paths", () => {
    expect(routePath({ page: "findings", repo: "acme/api" })).toBe("/findings?repo=acme%2Fapi");
    expect(routePath({ page: "overview" })).toBe("/");
    expect(routePath({ page: "welcome" })).toBe("/welcome");
    expect(routePath({ page: "repos" })).toBe("/repos");
    expect(routePath({ page: "repos", repo: "acme/api" })).toBe("/repos?repo=acme%2Fapi");
  });

  it("reads one pull request's findings, only with a repository and a plain number", () => {
    expect(parseRoute("/findings?repo=acme/api&pr=12")).toEqual({
      page: "findings",
      repo: "acme/api",
      pr: 12,
    });
    expect(routePath({ page: "findings", repo: "acme/api", pr: 12 })).toBe(
      "/findings?repo=acme%2Fapi&pr=12",
    );
    expect(parseRoute("/findings?repo=acme/api&pr=2147483647")).toMatchObject({
      pr: MAX_PR_NUMBER,
    });
    for (const pr of ["0", "-1", "1.5", "12abc", "1e3", "2147483648", "99999999999"]) {
      expect(parseRoute(`/findings?repo=acme/api&pr=${pr}`)).toEqual({
        page: "findings",
        repo: "acme/api",
      });
    }
    expect(parseRoute("/findings?pr=12")).toEqual({ page: "findings", repo: undefined });
    expect(findingsQuery(undefined, undefined)).toBe("");
    expect(findingsQuery("acme/api", undefined)).toBe("?repo=acme%2Fapi");
    expect(findingsQuery("acme/api", 12)).toBe("?repo=acme%2Fapi&pr=12");
  });

  it("reads one pull request's runs the same way (NIC-1145)", () => {
    expect(parseRoute("/runs?repo=acme/api&pr=12")).toEqual({
      page: "runs",
      repo: "acme/api",
      pr: 12,
    });
    expect(routePath({ page: "runs", repo: "acme/api", pr: 12 })).toBe(
      "/runs?repo=acme%2Fapi&pr=12",
    );
    expect(parseRoute("/runs?repo=acme/api&pr=2147483648")).toEqual({
      page: "runs",
      repo: "acme/api",
    });
    expect(parseRoute("/runs?pr=12")).toEqual({ page: "runs", repo: undefined });
  });
});

describe("a run's decision (NIC-1145)", () => {
  it("is the CLI's decision line, from the browser-safe entry point", async () => {
    const browser = await import("@lgtmoose/core/agent-markdown");
    const core = await import("@lgtmoose/core");
    const decision = {
      runId: "5eba8380-1111-4222-8333-444455556666",
      headSha: "abc1234def5678abc1234def5678abc1234def56",
      decision: "comment" as const,
      blocking: 0,
      shouldFix: 1,
      nits: 2,
      shadow: true,
    };
    expect(browser.decisionLine(decision)).toBe(core.decisionLine(decision));
    expect(browser.outcomeLabel("comment", true)).toBe("Comment (shadow)");
    expect(browser.decisionCounts({ blocking: 0, shouldFix: 1, nits: 2 })).toBe(
      "0 blocking · 1 should-fix · 2 nits",
    );
  });
});

describe("copy for agent", () => {
  it("is the CLI's markdown, from the browser-safe entry point", () => {
    const findings: AgentFinding[] = [
      {
        id: "0b61857d-3dc4-43e5-9bb2-6eafd3446db7",
        repo: "acme/api",
        number: 12,
        severity: "blocking",
        ruleCategory: "authz",
        title: "Missing check",
        body: "The handler skips the owner check.",
        path: "src/a.ts",
        line: 3,
        source: "self",
      },
    ];
    const input = { repo: "acme/api", number: 12, findings };
    expect(browserMarkdown(input)).toBe(cliMarkdown(input));
    expect(browserMarkdown(input)).toContain("lgtmoose findings ack <id> fixed");
  });
});

describe("labels", () => {
  it("says how long ago something was", () => {
    const now = Date.parse("2027-01-31T12:00:00Z");
    const said = (iso: string | undefined) => ago(iso, now);
    expect(said("2027-01-31T11:59:30Z")).toBe("just now");
    // A clock that's behind.
    expect(said("2027-01-31T12:05:00Z")).toBe("just now");
    expect(said("2027-01-31T11:58:30Z")).toBe("1 minute ago");
    expect(said("2027-01-31T09:01:00Z")).toBe("2 hours ago");
    expect(said("2027-01-30T11:00:00Z")).toBe("1 day ago");
    // Two days back on the calendar.
    expect(said("2027-01-29T13:00:00Z")).toBe("1 day ago");
    expect(said("2027-01-02T12:00:00Z")).toBe("29 days ago");
    expect(said("2027-01-01T06:00:00Z")).toBe("1 month ago");
    expect(said("2026-10-01T12:00:00Z")).toBe("4 months ago");
    expect(said("2026-01-30T12:00:00Z")).toBe("1 year ago");
    expect(said("2024-01-31T12:00:00Z")).toBe("3 years ago");
    expect(said("not a date")).toBeUndefined();
    expect(said(undefined)).toBeUndefined();
  });

  it("says something for each sign-in error, and a generic line for unknown ones", () => {
    for (const error of ["denied", "expired", "not-member", "not-configured", "github", "x"]) {
      expect(signInMessage(error)).toEqual(expect.any(String));
    }
    expect(signInMessage(undefined)).toBeUndefined();
    // Never repeats the code it was given.
    expect(signInMessage("<b>hi</b>")).not.toContain("<b>");
  });

  it("formats severity, money and durations", () => {
    expect(severityLabel("should_fix")).toBe("Should fix");
    expect(money(undefined)).toBe("—");
    expect(money(0.1234)).toBe("$0.1234");
    expect(money(12)).toBe("$12.00");
    expect(duration("2026-11-15T10:00:00Z", "2026-11-15T10:03:20Z")).toBe("3m 20s");
    expect(duration("2026-11-15T10:00:00Z", undefined)).toBe("—");
  });

  it("links a PR only from a valid repository and number", () => {
    expect(pullRequestUrl("acme/api", 3)).toBe("https://github.com/acme/api/pull/3");
    expect(pullRequestUrl('acme/api"><x', 3)).toBeUndefined();
    expect(pullRequestUrl("acme/api", -1)).toBeUndefined();
  });
});

describe("the Settings page (NIC-1408)", () => {
  it("has its own route", () => {
    expect(parseRoute("/settings")).toEqual({ page: "settings" });
    expect(routePath({ page: "settings" })).toBe("/settings");
  });

  it("has an address for each section, and none for a section there isn't", () => {
    for (const section of SETTINGS_SECTIONS) {
      const path = `/settings?section=${section}`;
      expect(routePath({ page: "settings", section })).toBe(path);
      expect(parseRoute(path)).toEqual({ page: "settings", section });
      expect(parseRoute(`#${path}`)).toEqual({ page: "settings", section });
      expect(signInHref(path)).toBe(`/api/auth/login?next=${encodeURIComponent(path)}`);
    }
    for (const unknown of ["nope", "", "Spend", "toString"]) {
      expect(parseRoute(`/settings?section=${unknown}`)).toEqual({ page: "settings" });
    }
  });

  it("reads a list setting's values from typed text, comma-separated", () => {
    expect(listValue(" lgtmoose, reviewer ,, ")).toEqual(["lgtmoose", "reviewer"]);
    expect(listValue("")).toEqual([]);
  });

  it("shows a value, and none as not set", () => {
    expect(settingValue(0.5)).toBe("0.5");
    expect(settingValue(null)).toBe("not set");
    expect(settingValue("text")).toBe("text");
    expect(settingValue(true)).toBe("true");
  });

  it("says where a value comes from", () => {
    expect(settingSource({ source: "file" })).toBe("from the deploy file");
    const updatedAt = "2026-12-01T10:00:00Z";
    expect(settingSource({ source: "database", updatedBy: "olga", updatedAt })).toBe(
      `set by olga on ${new Date(updatedAt).toLocaleDateString()}`,
    );
    expect(settingSource({ source: "database", updatedAt: "nonsense" })).toBe("set");
  });
});

describe("the Contributors page (NIC-1231)", () => {
  it("has its own route", () => {
    expect(parseRoute("/contributors")).toEqual({ page: "contributors" });
    expect(routePath({ page: "contributors" })).toBe("/contributors");
    expect(parseRoute("/contributors?view=team")).toEqual({ page: "contributors", view: "team" });
    expect(routePath({ page: "contributors", view: "team" })).toBe("/contributors?view=team");
    expect(parseRoute("/contributors?view=else")).toEqual({ page: "contributors" });
  });

  it("says how a token's last use went", () => {
    expect(lastUseLabel(undefined)).toBe("—");
    expect(lastUseLabel({ outcome: "ok" })).toBe("OK");
    expect(lastUseLabel({ outcome: "refused", fellBackTo: "bedrock" })).toBe(
      "Refused, fell back to bedrock",
    );
    expect(lastUseLabel({ outcome: "limit", fellBackTo: "bedrock", reason: "plan_limit" })).toBe(
      "Hit a plan limit, fell back to bedrock",
    );
    // A rate limit isn't a plan limit.
    expect(lastUseLabel({ outcome: "limit", fellBackTo: "bedrock", reason: "rate_limit" })).toBe(
      "Hit a rate limit, fell back to bedrock",
    );
    expect(lastUseLabel({ outcome: "limit" })).toBe("Hit a limit");
    expect(lastUseLabel({ outcome: "fell-back", fellBackTo: "bedrock" })).toBe(
      "Fell back to bedrock",
    );
  });

  it("flags a token that expires soon or has expired", () => {
    expect(expiryLabel(undefined, undefined)).toBe("—");
    expect(expiryLabel("2027-01-01T00:00:00Z", "soon")).toContain("expires soon");
    expect(expiryLabel("2027-01-01T00:00:00Z", "expired")).toMatch(/^Expired /);
  });

  it("says whose credential reviews run on, and 'Couldn't check' rather than guessing", () => {
    const row = { bot: false, you: false, userId: 7, token: "stored", runsOn: "own" };
    expect(runsOnLabel(row)).toBe("Own credential");
    expect(runsOnLabel({ ...row, token: "none", runsOn: "shared" })).toBe("None stored");
    // The store didn't answer: not "Shared provider", which could be wrong.
    expect(runsOnLabel({ ...row, token: "unknown", runsOn: "unknown" })).toBe("Couldn't check");
    expect(runsOnLabel({ ...row, bot: true, runsOn: "shared" })).toBe("Shared provider (bot)");
    // A bot never uses a token of its own, so it's the shared provider whatever its token
    // state, under docker compose too.
    for (const token of ["unavailable", "unknown", "none", "stored"]) {
      for (const runsOn of ["shared", "unknown", "own"]) {
        expect(runsOnLabel({ ...row, bot: true, token, runsOn })).toBe("Shared provider (bot)");
      }
    }
    // A year old: refused, so not "Own credential".
    expect(runsOnLabel({ ...row, runsOn: "expired" })).toBe("Expired token: not used");
    expect(runsOnLabel({ ...row, token: "unavailable", runsOn: "unknown" })).toBe(NOT_HERE);
    // Docker compose with personal tokens off: everyone's on the shared provider, said so.
    expect(runsOnLabel({ ...row, token: "unavailable", runsOn: "shared" })).toBe("Shared provider");
  });

  it("tells your own row without a user ID to sign in again, and others' that none is recorded", () => {
    const noId = { bot: false, userId: undefined, token: "unknown", runsOn: "unknown" };
    expect(runsOnLabel({ ...noId, you: true })).toBe("Unknown: sign in again");
    expect(runsOnLabel({ ...noId, you: false })).toBe("Unknown (no user ID recorded yet)");
    // With personal tokens off, everyone runs on the shared provider, ID or not.
    expect(runsOnLabel({ ...noId, you: false, runsOn: "shared" })).toBe("Shared provider");
    expect(runsOnLabel({ ...noId, you: true, runsOn: "shared" })).toBe("Shared provider");
  });

  it("builds a token field no browser offers to save as a password", async () => {
    const attributes = tokenInputAttributes();
    expect(attributes).toMatchObject({
      type: "text",
      class: "masked",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      required: "",
    });
    // Nothing that names it a password: no password type, and no name or id at all.
    expect(JSON.stringify(attributes).toLowerCase()).not.toContain("password");
    expect(attributes).not.toHaveProperty("name");
    expect(attributes).not.toHaveProperty("id");
    // The page masks the field with CSS (the form's field: views/contributors.test.tsx).
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const css = await readFile(join(dir, "app.css"), "utf8");
    expect(css).toMatch(/\.masked \{\s*-webkit-text-security: disc;/);
  });

  it("offers nothing when your accounts couldn't be checked, rather than claim there's none", () => {
    const form = { manage: "dashboard", canChange: true };
    expect(ownCardMode(form, undefined)).toBe("unknown");
    expect(ownCardMode(form, { accounts: [] })).toBe("accounts");
  });

  it("says a token is stored, without placeholder dashes, when its date isn't known", () => {
    expect(storedStatus({})).toBe("A token is stored.");
    expect(storedStatus({ storedAt: "2026-11-01T10:00:00Z" })).not.toContain("Expires");
  });

  it("says an account is ready only when it is, and until when it rests (NIC-2618)", () => {
    const now = new Date(2026, 11, 3, 12, 0);
    const restingUntil = new Date(2026, 11, 3, 14, 20).toISOString();
    const resting = (state: string, restingReason: string) =>
      accountState({ state, restingUntil, restingReason }, now);
    expect(accountState({ state: "ready" })).toEqual({ badge: "Ready", tone: "accent" });
    expect(resting("resting", "plan_limit")).toMatchObject({
      badge: `Resting until ${until(restingUntil, now)}`,
      hint: expect.stringMatching(/bought credits or raised the plan\?.+end the wait/i),
    });
    // Replacing a refused one with itself is no use.
    expect(resting("resting", "auth")).toMatchObject({
      badge: expect.stringContaining("Refused"),
      hint: "The provider refused it. If it was revoked, replace it.",
    });
    expect(resting("unsure", "plan_limit")).toMatchObject({
      badge: "Not known",
      hint: expect.stringContaining("may be resting until"),
    });
    // Whatever it's said to rest until.
    expect(accountState({ state: "resting", restingUntil, expiry: "expired" })).toMatchObject({
      badge: "Expired",
      hint: "The provider refuses it by now. Replace it.",
    });
  });

  it("says what's stored for an account by the day", () => {
    const stored = { auth: "oauth-token", storedAt: "2026-11-01T12:00:00Z" };
    const expiresAt = "2027-11-01T12:00:00Z";
    expect(accountDetails({ ...stored, expiresAt, expiry: "ok" })).toMatch(
      /^Claude token \(claude setup-token\), stored .*2026, expires .*2027$/,
    );
    expect(accountDetails({ ...stored, expiresAt, expiry: "soon" })).toContain("expires soon, on");
    expect(accountDetails({ auth: "api-key" })).toBe("API key, stored");
  });

  it("gives a time in the viewer's zone, with the day when it isn't today", () => {
    const now = new Date(2026, 11, 3, 12, 0);
    const today = until(new Date(2026, 11, 3, 14, 20).toISOString(), now);
    const later = until(new Date(2026, 11, 5, 14, 20).toISOString(), now);
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
      .formatToParts(now)
      .find(({ type }) => type === "timeZoneName")?.value;
    expect(today).toContain("20");
    expect(today).toContain(zone);
    expect(today).not.toContain("Dec");
    expect(later).toContain("Dec");
    expect(until("nonsense")).toBe("—");
  });

  it("says why there's no room for another account, and when there is", () => {
    const five = [1, 2, 3, 4, 5];
    expect(accountsFullText({ accounts: five, removed: 0 })).toBe(
      "You have 5 accounts, the most a provider takes. You can replace one you have at any time.",
    );
    const freeAt = "2027-01-03T10:00:00Z";
    expect(accountsFullText({ accounts: [1], removed: 4, freeAt })).toBe(
      `You have 1 account, and 4 you removed still count until deleted: that's the most a provider takes. There's room again on ${until(freeAt)}, or soon after. You can replace one you have at any time.`,
    );
  });

  it("says a failed last use failed", () => {
    expect(lastUseLabel({ outcome: "failed" })).toBe("Failed");
    expect(lastUseLabel({ outcome: "refused" })).toBe("Refused");
  });

  it("says what a store or remove did, from the API's reply", () => {
    expect(tokenChangeMessage("store", { stored: true, storedAt: "2026-12-01T10:00:00Z" })).toMatch(
      /^Your token is stored \(.+\)\.$/,
    );
    expect(tokenChangeMessage("store", { stored: true })).toBe("Your token is stored.");
    // The same token stored again: when it was first stored, said as that.
    expect(
      tokenChangeMessage("store", {
        stored: true,
        storedAt: "2026-03-01T10:00:00Z",
        firstStoredKept: true,
      }),
    ).toMatch(/^Your token is stored \(first stored .+\)\.$/);
    expect(
      tokenChangeMessage("store", { stored: true, storedAt: "2026-03-01T10:00:00Z" }),
    ).not.toContain("first stored");
    // Only its first-stored date couldn't be read: nothing about the login.
    expect(tokenChangeMessage("store", { stored: true, dateTagged: false })).toBe(
      "Your token is stored. When it was first stored couldn't be read, so its expiry counts from now. Storing the same token again retries, and keeps the date it was first stored.",
    );
    // Stored, but its tags weren't updated: the CLI's warning.
    expect(tokenChangeMessage("store", { stored: true, tagged: false })).toBe(
      "Your token is stored. Its tags couldn't be updated, so its expiry counts from now, not from when this token was first stored. Storing the same token again retries, and keeps the date it was first stored.",
    );
    expect(
      tokenChangeMessage("remove", {
        status: "removed",
        recoverableDays: 7,
        recoverableUntil: "2026-12-08T10:00:00Z",
      }),
    ).toMatch(
      /^LGTMoose no longer uses your token\. Its secret, with every version, is deleted on .+\. If you store a new token before then, the secret is kept, and the removed token's version stays in it, though LGTMoose never uses it\. If the token may have leaked, revoke it with Anthropic too, in your claude\.ai settings\.$/,
    );
    // Never that the old token comes back, nor that it's erased: its versions stay until the
    // secret is deleted.
    const removed = tokenChangeMessage("remove", {
      status: "removed",
      recoverableUntil: "2026-12-08T10:00:00Z",
    });
    expect(removed).not.toMatch(/recover|erase/i);
    // Storing again within the window keeps the secret, and the removed token's version in it.
    expect(removed).toContain("the removed token's version stays in it");
    expect(removeConfirmText(7)).toContain("the removed token's version stays in it");
    // The tombstone landed, but the delete didn't: no longer used, and how to schedule it.
    expect(tokenChangeMessage("remove", { status: "removed", scheduled: false })).toBe(
      "LGTMoose no longer uses your token, but its secret couldn't be scheduled for deletion. Remove it again with pnpm lgtmoose auth remove --mine to schedule it. If the token may have leaked, revoke it with Anthropic too, in your claude.ai settings.",
    );
    expect(tokenChangeMessage("remove", { status: "missing" })).toBe("You had no token stored.");
    expect(tokenChangeMessage("remove", { status: "already-removed" })).toBe(
      "Your token was already removed.",
    );
  });

  it("shows a change's message only on the page it was sent from", () => {
    const sent = { renders: 4, location: "/contributors" };
    // Only its own re-render ran since, on the same page: shown.
    expect(sameView(sent, { renders: 5, location: "/contributors" })).toBe(true);
    // The person went elsewhere meanwhile (another render), or is on another page: not shown.
    expect(sameView(sent, { renders: 6, location: "/contributors" })).toBe(false);
    expect(sameView(sent, { renders: 5, location: "/usage" })).toBe(false);
    // Captured before the POST goes out: navigating while it's pending runs another render, so
    // `sameView` says no when the answer comes (the page itself: views/contributors.test.tsx).
    const navigatedDuringPost = { renders: 4 + 1, location: "/usage" };
    expect(
      sameView({ renders: 4, location: "/contributors" }, { ...navigatedDuringPost, renders: 7 }),
    ).toBe(false);
  });

  it("confirms a removal with the deployment's recovery window, not a fixed one", () => {
    expect(removeConfirmText(14)).toBe(
      "Remove your Claude token? LGTMoose stops using it at once. Its secret, with every version, is deleted after 14 days. If you store a new token within those 14 days, the secret is kept, and the removed token's version stays in it, though LGTMoose never uses it. If the token may have leaked, revoke it with Anthropic too, in your claude.ai settings.",
    );
    expect(removeConfirmText(undefined)).toBe(
      "Remove your Claude token? LGTMoose stops using it at once. If the token may have leaked, revoke it with Anthropic too, in your claude.ai settings.",
    );
    // Never that it's erased: its earlier versions stay until the secret is deleted.
    expect(removeConfirmText(14)).not.toMatch(/erase/i);
    // One of several: storing a new one doesn't take its secret back.
    const one = { name: 'your claude account "Work"', harness: "claude-code", counts: true };
    for (const text of [
      removeConfirmText(14, one),
      tokenChangeMessage("remove", { recoverableUntil: "2026-12-08T10:00:00Z" }, one),
    ]) {
      expect(text).toContain("it still counts toward the most accounts a provider takes");
      expect(text).not.toContain("the secret is kept");
    }
  });

  it("points to the CLI under docker compose, and asks an old session to sign in again", () => {
    expect(ownCardMode({ manage: "cli", canChange: false }, undefined)).toBe("cli");
    expect(ownCardMode({ manage: "dashboard", canChange: false }, undefined)).toBe("sign-in-again");
  });

  it("keeps the pasted token until the warning is confirmed, and sends it only then", () => {
    expect(tokenSubmission("sk-ant-oat01-x", false)).toEqual({
      send: false,
      problem: "Confirm that you've read the warning first.",
    });
    expect(tokenSubmission("sk-ant-oat01-x", true)).toEqual({
      send: true,
      token: "sk-ant-oat01-x",
    });
  });

  it("explains the token form's refusals without repeating what was sent", () => {
    expect(tokenRefusal(400, "confirm-terms")).toContain("Confirm");
    expect(tokenRefusal(400, "not-a-claude-token")).toContain("sk-ant-oat");
    expect(tokenRefusal(409, "sign-in-again")).toContain("Sign out and in again");
    expect(tokenRefusal(500, undefined)).toBe("The dashboard API answered 500.");
    // A body the API couldn't take (too long, say) gets words of its own.
    expect(tokenRefusal(400, "bad-body")).toBe(
      "That doesn't look like a token. Paste only the token line from claude setup-token: it starts with sk-ant-oat.",
    );
  });

  it("puts a refused paste back to fix, and nothing back once taken or failed", () => {
    expect(refillAfter(400)).toBe(true);
    for (const status of [200, 409, 500, 502, 503]) expect(refillAfter(status)).toBe(false);
  });
});

describe("personal providers on the Contributors page (NIC-1230)", () => {
  it("names each kind of credential, and builds each one's field without a password type", () => {
    expect(authLabel("api-key")).toBe("API key");
    expect(authLabel("chatgpt-login")).toBe("ChatGPT sign-in (auth.json)");
    const key = tokenInputAttributes("api-key");
    expect(key).toMatchObject({ type: "text", class: "masked", "aria-label": "API key" });
    expect(JSON.stringify(key).toLowerCase()).not.toContain("password");
    expect(tokenInputAttributes()).toMatchObject({ placeholder: "sk-ant-oat…" });
  });

  it("says where to revoke by provider, and shows no expiry for a credential without one", () => {
    const codex = { name: "your codex credential", harness: "codex" };
    expect(removeConfirmText(7, codex)).toMatch(/^Remove your codex credential\?/);
    expect(removeConfirmText(7, codex)).toContain("revoke it with OpenAI");
    expect(removeConfirmText(7, codex)).not.toContain("Anthropic");
    expect(tokenChangeMessage("remove", { status: "removed" }, { harness: "codex" })).toContain(
      "OpenAI",
    );
    // An Anthropic API key is revoked in the Anthropic Console, not claude.ai.
    const key = { name: "your claude-api credential", harness: "claude-code", auth: "api-key" };
    expect(removeConfirmText(7, key)).toContain("Anthropic Console");
    expect(removeConfirmText(7, key)).not.toContain("claude.ai");
    expect(revokeAdvice("claude-code", "oauth-token")).toContain("claude.ai");
    expect(revokeAdvice("codex", "api-key")).toContain("OpenAI");
    // So is one for the Agent SDK.
    expect(revokeAdvice("agent-sdk", "api-key")).toContain("Anthropic Console");
    expect(revokeAdvice("agent-sdk", "api-key")).not.toContain("claude.ai");
    // One for a provider the config no longer has names no vendor.
    expect(revokeAdvice("unknown", "api-key")).toBe(
      "If it may have leaked, revoke it where it was issued too.",
    );
    // The command to retry a removal names the provider.
    const command = "pnpm lgtmoose auth remove --mine --id codex";
    expect(
      tokenChangeMessage(
        "remove",
        { status: "removed", scheduled: false },
        { harness: "codex", removeCommand: command },
      ),
    ).toContain(`Remove it again with ${command} to schedule it.`);
  });
});

describe("a run's providers on the Runs page (NIC-1335)", () => {
  it("lists a run on shared providers only as their ids", () => {
    expect(
      runProvidersLabel({
        providers: ["bedrock", "claude"],
        personalProviders: [],
        authorCredential: false,
      }),
    ).toBe("bedrock, claude");
  });

  it("marks a personal provider as the author's", () => {
    expect(
      runProvidersLabel({
        providers: [],
        personalProviders: ["claude-personal"],
        authorCredential: false,
      }),
    ).toBe("claude-personal (author's)");
  });

  it("shows a credential it doesn't name as the author's credential, not a provider", () => {
    // Not shown to this viewer, or a token recorded before personal providers: the same words.
    const label = runProvidersLabel({
      providers: ["bedrock"],
      personalProviders: [],
      authorCredential: true,
    });
    expect(label).toBe("bedrock, author's credential");
    expect(label).not.toContain("person");
  });

  it("lists shared and personal providers together", () => {
    expect(
      runProvidersLabel({
        providers: ["bedrock"],
        personalProviders: ["claude-personal"],
        authorCredential: false,
      }),
    ).toBe("bedrock, claude-personal (author's)");
  });

  it("says an older row beside a named personal provider didn't record its provider", () => {
    // Owners and the author: a batch on `claude-personal`, and one recorded before it was named.
    expect(
      runProvidersLabel({
        providers: ["bedrock"],
        personalProviders: ["claude-personal"],
        authorCredential: true,
      }),
    ).toBe("bedrock, claude-personal (author's), author's credential (provider not recorded)");
  });

  it("shows a dash for none, or for an older API's reply without the new fields", () => {
    expect(runProvidersLabel({ providers: [] })).toBe("—");
    expect(runProvidersLabel({ providers: ["bedrock"] })).toBe("bedrock");
  });
});

describe("source", () => {
  it("never builds HTML from strings", async () => {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const files = (await readdir(dir, { recursive: true })).filter(
      (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name),
    );
    expect(files).toContain("views/findings.tsx");
    for (const name of files) {
      const text = await readFile(join(dir, name), "utf8");
      for (const sink of [
        "dangerouslySetInnerHTML",
        "innerHTML",
        "outerHTML",
        "insertAdjacentHTML",
        "document.write",
        "eval(",
      ]) {
        expect(text, `${name} uses ${sink}`).not.toContain(sink);
      }
    }
  });
});

describe("numbers and refusals", () => {
  it("formats shares and counts", () => {
    expect(percent(0.625)).toBe("63%");
    expect(percent(undefined)).toBe("—");
    expect(count(12345)).toBe("12,345");
  });

  it("says why an answer wasn't taken, in the API's words where it has them", () => {
    expect(answerRefusal(403, "needs write access on acme/api")).toBe(
      "needs write access on acme/api",
    );
    expect(answerRefusal(403, undefined)).toEqual(expect.any(String));
    expect(answerRefusal(400, "a decline needs a reason")).toContain("a decline needs a reason");
    expect(answerRefusal(404, undefined)).toContain("isn't there");
    expect(answerRefusal(409, "a recheck can't check this finding")).toBe(
      "a recheck can't check this finding",
    );
    expect(answerRefusal(503, undefined)).toContain("Try again");
    expect(answerRefusal(500, undefined)).toContain("500");
  });

  it("checks a decline reason as the API does", () => {
    expect(DECLINE_REASON_LIMIT).toBe(MAX_DECLINE_REASON);
    expect(declineReasonProblem("   ")).toContain("needs a reason");
    expect(declineReasonProblem(`  ${"x".repeat(DECLINE_REASON_LIMIT)}  `)).toBeUndefined();
    expect(declineReasonProblem("x".repeat(DECLINE_REASON_LIMIT + 1))).toContain("at most");
    expect(declineReasonProblem("ok\u0000")).toContain("NUL");
    expect(declineReasonProblem("Covered by the caller's check")).toBeUndefined();
  });

  it("says when a finding waits for its recheck, and who said it's fixed", () => {
    expect(answerState({})).toBeUndefined();
    expect(answerState({ fixClaimedAt: "2026-11-23T10:00:00.000Z", fixClaimedBy: "octocat" })).toBe(
      "Fixed: waiting for recheck by octocat",
    );
    expect(answerState({ fixClaimedAt: "2026-11-23T10:00:00.000Z" })).toBe(
      "Fixed: waiting for recheck",
    );
  });

  // NIC-1202: a run looked at the claim, and its reason says what it waits for.
  it("says who said it's fixed, without the wait, once a run has given its reason", () => {
    const blocker = { reason: "fix_not_named" as const, detail: "claim" };
    expect(
      answerState({ fixClaimedAt: "2026-11-23T10:00:00.000Z", fixClaimedBy: "octocat", blocker }),
    ).toBe("Fixed by octocat");
    expect(answerState({ fixClaimedAt: "2026-11-23T10:00:00.000Z", blocker })).toBe("Marked fixed");
    expect(answerState({ blocker })).toBeUndefined();
  });

  it("shows the same reason as the CLI's markdown", () => {
    const blocker = { reason: "recheck_limit" as const };
    const finding: AgentFinding = {
      id: "0b61857d-3dc4-43e5-9bb2-6eafd3446db7",
      repo: "acme/app",
      number: 7,
      severity: "blocking",
      ruleCategory: "correctness",
      title: "t",
      body: "b",
      blocker,
    };
    const md = browserMarkdown({ repo: "acme/app", number: 7, findings: [finding] });
    expect(md).toContain(`- Still open: ${blockerText(blocker).why}`);
    expect(md).toBe(cliMarkdown({ repo: "acme/app", number: 7, findings: [finding] }));
  });

  it("says why a learning wasn't changed", () => {
    expect(learningRefusal(403, "needs write")).toBe("needs write");
    expect(learningRefusal(403, undefined)).toEqual(expect.any(String));
    expect(learningRefusal(404, undefined)).toContain("isn't there");
    expect(learningRefusal(500, undefined)).toContain("500");
  });

  it("matches extension routes only when registered and never shadows built-in routes (NIC-1568)", () => {
    const ext = {
      id: "ext-insights",
      matchesRoute: (pathname: string) =>
        pathname === "/insights" || pathname.startsWith("/insights/"),
    };
    expect(parseRoute("/insights")).toEqual({ page: "repos" });
    expect(parseRoute("/insights?tab=monthly", [ext])).toEqual({
      page: "extension",
      extensionId: "ext-insights",
      path: "/insights",
      search: "tab=monthly",
    });
    expect(parseRoute("#/insights?tab=monthly", [ext])).toEqual({
      page: "extension",
      extensionId: "ext-insights",
      path: "/insights",
      search: "tab=monthly",
    });
    expect(parseRoute("/insights/detail", [ext])).toEqual({
      page: "extension",
      extensionId: "ext-insights",
      path: "/insights/detail",
      search: "",
    });
    expect(
      routePath({
        page: "extension",
        extensionId: "ext-insights",
        path: "/insights",
        search: "tab=monthly",
      }),
    ).toBe("/insights?tab=monthly");
    expect(parseRoute("/settings", [{ id: "greedy", matchesRoute: () => true }])).toEqual({
      page: "settings",
    });
    expect(parseRoute("#/settings", [{ id: "greedy", matchesRoute: () => true }])).toEqual({
      page: "settings",
    });
  });
});
