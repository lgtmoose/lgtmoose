import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLOUD_MAX_INSTALL_REPOS_PER_EVENT,
  DEFAULT_CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN,
  buildGatewayRateLimitedEmf,
  buildGatewaySpamBlockedEmf,
  createCloudAbuseGuard,
  extractWebhookAbuseContext,
  readCloudAbuseGuardConfig,
} from "./abuse-guard.js";

describe("gateway Cloud webhook abuse guard (NIC-1072)", () => {
  it("reads defaults and custom env configuration cleanly", () => {
    expect(readCloudAbuseGuardConfig({})).toMatchObject({
      ratePerMin: DEFAULT_CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN,
      maxInstallReposPerEvent: DEFAULT_CLOUD_MAX_INSTALL_REPOS_PER_EVENT,
    });
    expect([...readCloudAbuseGuardConfig({}).blockedInstallationIds]).toEqual([]);
    expect([...readCloudAbuseGuardConfig({}).blockedAccountLogins]).toEqual([]);

    const parsed = readCloudAbuseGuardConfig({
      CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN: "60",
      CLOUD_BLOCKED_INSTALLATION_IDS: "101, 202, invalid, -1",
      CLOUD_BLOCKED_ACCOUNT_LOGINS: "Spam-Org, BAD-USER , ",
      CLOUD_MAX_INSTALL_REPOS_PER_EVENT: "250",
    });
    expect(parsed.ratePerMin).toBe(60);
    expect([...parsed.blockedInstallationIds]).toEqual([101, 202]);
    expect([...parsed.blockedAccountLogins]).toEqual(["spam-org", "bad-user"]);
    expect(parsed.maxInstallReposPerEvent).toBe(250);

    // Invalid numeric settings safely fall back to defaults instead of breaking gateway startup.
    const fallback = readCloudAbuseGuardConfig({
      CLOUD_WEBHOOK_INSTALL_RATE_PER_MIN: "0",
      CLOUD_MAX_INSTALL_REPOS_PER_EVENT: "not-a-number",
    });
    expect(fallback.ratePerMin).toBe(120);
    expect(fallback.maxInstallReposPerEvent).toBe(500);
  });

  it("extracts installationId, accountLogin, and repoCount from installation and PR payloads", () => {
    expect(
      extractWebhookAbuseContext("installation", {
        action: "created",
        installation: { id: 777, account: { login: "Spam-Org" } },
        repositories: [{ full_name: "a/b" }, { full_name: "a/c" }],
      }),
    ).toEqual({ installationId: 777, accountLogin: "Spam-Org", repoCount: 2 });

    expect(
      extractWebhookAbuseContext("installation_repositories", {
        action: "added",
        installation: { id: 888, account: { login: "Octo" } },
        repositories_added: [{ full_name: "o/1" }],
        repositories_removed: [{ full_name: "o/2" }, { full_name: "o/3" }],
      }),
    ).toEqual({ installationId: 888, accountLogin: "Octo", repoCount: 1 });

    // Removal/deletion events are not blocked by repo-onboarding cap.
    expect(
      extractWebhookAbuseContext("installation_repositories", {
        action: "removed",
        installation: { id: 888, account: { login: "Octo" } },
        repositories_removed: Array.from({ length: 600 }, (_, i) => ({ full_name: `o/${i}` })),
      }),
    ).toEqual({ installationId: 888, accountLogin: "Octo" });

    expect(
      extractWebhookAbuseContext("pull_request", {
        installation: { id: 999 },
        repository: { owner: { login: "Acme-Corp" } },
      }),
    ).toEqual({ installationId: 999, accountLogin: "Acme-Corp" });
  });

  it("enforces sliding-window per-installation rate limits with Retry-After", () => {
    const guard = createCloudAbuseGuard({ ratePerMin: 2, windowMs: 60_000 });
    const t0 = new Date("2026-12-13T10:00:00.000Z");
    const t1 = new Date("2026-12-13T10:00:20.000Z");
    const t2 = new Date("2026-12-13T10:00:40.000Z");
    const t3 = new Date("2026-12-13T10:01:01.000Z");

    expect(guard.check({ event: "pull_request", installationId: 10, now: t0 })).toEqual({
      allowed: true,
    });
    expect(guard.check({ event: "pull_request", installationId: 10, now: t1 })).toEqual({
      allowed: true,
    });
    // Another installation stays completely independent.
    expect(guard.check({ event: "pull_request", installationId: 20, now: t1 })).toEqual({
      allowed: true,
    });
    // Third delivery in 40s exceeds 2/min limit; oldest request at t0 expires in 20s.
    expect(guard.check({ event: "pull_request", installationId: 10, now: t2 })).toEqual({
      allowed: false,
      kind: "rate_limit",
      installationId: 10,
      retryAfterSeconds: 20,
      limitPerMin: 2,
    });
    // Once t0 falls outside the 60s sliding window, delivery succeeds again.
    expect(guard.check({ event: "pull_request", installationId: 10, now: t3 })).toEqual({
      allowed: true,
    });
  });

  it("blocks configured spam installation IDs, lowercased logins, and excessive repo counts", () => {
    const guard = createCloudAbuseGuard({
      blockedInstallationIds: [555],
      blockedAccountLogins: ["Evil-Spam-Org"],
      maxInstallReposPerEvent: 3,
    });
    const now = new Date("2026-12-13T10:00:00.000Z");

    expect(
      guard.check({ event: "pull_request", installationId: 555, accountLogin: "ok", now }),
    ).toEqual({
      allowed: false,
      kind: "spam",
      reason: "blocked_installation",
      installationId: 555,
    });

    expect(
      guard.check({
        event: "installation",
        installationId: 556,
        accountLogin: "evil-spam-org",
        now,
      }),
    ).toEqual({
      allowed: false,
      kind: "spam",
      reason: "blocked_account",
      installationId: 556,
    });

    expect(
      guard.check({
        event: "installation",
        installationId: 557,
        accountLogin: "legit",
        repoCount: 4,
        now,
      }),
    ).toEqual({
      allowed: false,
      kind: "spam",
      reason: "excessive_installation_repos",
      installationId: 557,
      repoCount: 4,
    });

    expect(
      guard.check({
        event: "installation",
        installationId: 557,
        accountLogin: "legit",
        repoCount: 3,
        now,
      }),
    ).toEqual({ allowed: true });
  });

  it("builds cardinality-safe EMF payloads without secrets or payload content", () => {
    const now = new Date("2026-12-13T10:00:00.000Z");
    const rateLimited = buildGatewayRateLimitedEmf({
      event: "pull_request",
      deliveryId: "deliv-1",
      installationId: 42,
      retryAfterSeconds: 15,
      limitPerMin: 120,
      now,
    });
    expect(rateLimited).toEqual({
      _aws: {
        Timestamp: now.getTime(),
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Scope"]],
            Metrics: [{ Name: "GatewayInstallationRateLimited", Unit: "Count" }],
          },
        ],
      },
      Scope: "abuse_guard",
      GatewayInstallationRateLimited: 1,
      event: "pull_request",
      deliveryId: "deliv-1",
      installationId: 42,
      retryAfterSeconds: 15,
      limitPerMin: 120,
    });

    const spamBlocked = buildGatewaySpamBlockedEmf({
      event: "installation",
      deliveryId: "deliv-2",
      reason: "excessive_installation_repos",
      installationId: 43,
      repoCount: 501,
      now,
    });
    expect(spamBlocked).toEqual({
      _aws: {
        Timestamp: now.getTime(),
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Scope"]],
            Metrics: [{ Name: "GatewaySpamInstallBlocked", Unit: "Count" }],
          },
        ],
      },
      Scope: "abuse_guard",
      GatewaySpamInstallBlocked: 1,
      event: "installation",
      deliveryId: "deliv-2",
      reason: "excessive_installation_repos",
      installationId: 43,
      repoCount: 501,
    });
  });
});
