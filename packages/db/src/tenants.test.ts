import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { tenantRepositories, tenants } from "./schema.js";
import {
  findTenantByInstallationId,
  isTenantActive,
  listActiveInstallationTenants,
  listTenantRepositories,
  resolveTenantForInstallation,
  setTenantRepositoriesEnabled,
  syncInstallationRepositories,
  updateTenantLifecycleStatus,
  upsertTenantFromInstallation,
} from "./tenants.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("tenant lifecycle and repository sync store (NIC-1548)", () => {
  it("provisions a tenant from installation.created idempotently and syncs repositories", async () => {
    const createdAt = new Date("2026-12-11T10:00:00Z");
    const tenant = await upsertTenantFromInstallation(
      db,
      {
        githubInstallationId: 7001,
        githubAccountId: 8001,
        login: "Acme-Org",
        accountType: "Organization",
        repositories: [
          { id: 11, fullName: "Acme-Org/API", private: true },
          { id: 12, fullName: "acme-org/web", private: false },
          // Case-insensitive duplicate in same payload should not fail ON CONFLICT DO UPDATE.
          { id: 11, fullName: "acme-org/api", private: true },
        ],
      },
      () => createdAt,
    );
    expect(tenant.githubInstallationId).toBe(7001);
    expect(tenant.githubAccountId).toBe(8001);
    expect(tenant.login).toBe("Acme-Org");
    expect(tenant.status).toBe("trial");
    expect(tenant.plan).toBe("trial");

    expect(
      (await listTenantRepositories(db, tenant.id)).map((row) => ({
        repo: row.repo,
        githubRepoId: row.githubRepoId,
        private: row.private,
      })),
    ).toEqual([
      { repo: "acme-org/api", githubRepoId: 11, private: true },
      { repo: "acme-org/web", githubRepoId: 12, private: false },
    ]);

    // Simulate tenant upgrading to paid active plan; a redelivered installation.created must not downgrade it.
    await db
      .update(tenants)
      .set({ plan: "pro", status: "active" })
      .where(eq(tenants.id, tenant.id));

    const redelivered = await upsertTenantFromInstallation(
      db,
      {
        githubInstallationId: 7001,
        githubAccountId: 8001,
        login: "Acme-Renamed",
        accountType: "Organization",
        initialStatus: "pending",
        repositories: [{ id: 13, fullName: "Acme-Org/CLI", private: false }],
      },
      () => new Date("2026-12-11T10:05:00Z"),
    );
    expect(redelivered.id).toBe(tenant.id);
    expect(redelivered.login).toBe("Acme-Renamed");
    expect(redelivered.plan).toBe("pro");
    expect(redelivered.status).toBe("active");
    expect((await listTenantRepositories(db, tenant.id)).map((r) => r.repo)).toEqual([
      "acme-org/api",
      "acme-org/cli",
      "acme-org/web",
    ]);
  });

  it("never replaces a stored account ID with none, and sets a missing one (NIC-2499)", async () => {
    const event = { githubInstallationId: 7091, login: "acme-id", accountType: "Organization" };
    const listed = async () =>
      (await listActiveInstallationTenants(db)).find((row) => row.githubInstallationId === 7091)
        ?.githubAccountId;
    await upsertTenantFromInstallation(db, event);
    expect(await listed()).toBeNull();
    // `installation.created` delivered again repairs it.
    await upsertTenantFromInstallation(db, { ...event, githubAccountId: 8091 });
    expect(await listed()).toBe(8091);
    const again = await upsertTenantFromInstallation(db, { ...event, login: "acme-id-new" });
    expect(again).toMatchObject({ githubAccountId: 8091, login: "acme-id-new" });
    await db.update(tenants).set({ status: "deleted" }).where(eq(tenants.id, again.id));
  });

  it("supports initialStatus pending and syncs added/removed repositories case-insensitively", async () => {
    const tenant = await upsertTenantFromInstallation(db, {
      githubInstallationId: 7002,
      githubAccountId: 8002,
      login: "Beta-User",
      accountType: "User",
      initialStatus: "pending",
    });
    expect(tenant.status).toBe("pending");
    expect(await listTenantRepositories(db, tenant.id)).toEqual([]);

    const synced1 = await syncInstallationRepositories(db, {
      githubInstallationId: 7002,
      added: [
        { id: 21, fullName: "Beta-User/One", private: false },
        { id: 22, fullName: "Beta-User/Two", private: true },
      ],
    });
    expect(synced1?.added).toBe(2);
    expect(synced1?.removed).toBe(0);

    const synced2 = await syncInstallationRepositories(db, {
      githubInstallationId: 7002,
      added: [{ id: 21, fullName: "beta-user/one", private: true }],
      removed: [{ id: 22, fullName: "BETA-USER/TWO" }],
    });
    expect(synced2?.added).toBe(1);
    expect(synced2?.removed).toBe(1);
    expect(
      (await listTenantRepositories(db, tenant.id)).map((r) => ({
        repo: r.repo,
        private: r.private,
      })),
    ).toEqual([{ repo: "beta-user/one", private: true }]);

    expect(
      await syncInstallationRepositories(db, {
        githubInstallationId: 999_999,
        added: [{ fullName: "unknown/repo" }],
      }),
    ).toBeUndefined();
  });

  it("handles suspend, unsuspend for trial and active plans, and never resurrects deleted tenants", async () => {
    const trialTenant = await upsertTenantFromInstallation(db, {
      githubInstallationId: 7003,
      login: "trial-org",
      accountType: "Organization",
      repositories: [{ id: 31, fullName: "trial-org/repo", private: true }],
    });

    const suspendedTrial = await updateTenantLifecycleStatus(db, {
      githubInstallationId: 7003,
      action: "suspend",
    });
    expect(suspendedTrial?.status).toBe("suspended");

    const unsuspendedTrial = await updateTenantLifecycleStatus(db, {
      githubInstallationId: 7003,
      action: "unsuspend",
    });
    expect(unsuspendedTrial?.status).toBe("trial");

    await db
      .update(tenants)
      .set({ plan: "pro", status: "active" })
      .where(eq(tenants.id, trialTenant.id));

    await updateTenantLifecycleStatus(db, { githubInstallationId: 7003, action: "suspend" });
    const unsuspendedPro = await updateTenantLifecycleStatus(db, {
      githubInstallationId: 7003,
      action: "unsuspend",
    });
    expect(unsuspendedPro?.status).toBe("active");

    const deleted = await updateTenantLifecycleStatus(db, {
      githubInstallationId: 7003,
      action: "deleted",
    });
    expect(deleted?.status).toBe("deleted");

    // Neither suspend, unsuspend, redelivered created, nor repository sync resurrects a deleted tenant.
    expect(
      (await updateTenantLifecycleStatus(db, { githubInstallationId: 7003, action: "unsuspend" }))
        ?.status,
    ).toBe("deleted");
    expect(
      (await updateTenantLifecycleStatus(db, { githubInstallationId: 7003, action: "suspend" }))
        ?.status,
    ).toBe("deleted");
    expect(
      (
        await upsertTenantFromInstallation(db, {
          githubInstallationId: 7003,
          login: "trial-org",
          accountType: "Organization",
        })
      ).status,
    ).toBe("deleted");
    const afterDeletedSync = await syncInstallationRepositories(db, {
      githubInstallationId: 7003,
      added: [{ id: 32, fullName: "trial-org/new" }],
    });
    expect(afterDeletedSync).toMatchObject({ added: 0, removed: 0 });
    expect((await findTenantByInstallationId(db, 7003))?.status).toBe("deleted");
    expect(
      await updateTenantLifecycleStatus(db, { githubInstallationId: 999_999, action: "deleted" }),
    ).toBeUndefined();
  });

  it("gates installations by active status and synced tenant_repositories", async () => {
    expect(isTenantActive("trial")).toBe(true);
    expect(isTenantActive("active")).toBe(true);
    expect(isTenantActive("pending")).toBe(false);
    expect(isTenantActive("suspended")).toBe(false);
    expect(isTenantActive("deleted")).toBe(false);

    expect(
      await resolveTenantForInstallation(db, {
        githubInstallationId: 999_888,
        repo: "unknown/repo",
      }),
    ).toEqual({ allowed: false, reason: "unknown_installation" });

    const trialTenant = await upsertTenantFromInstallation(db, {
      githubInstallationId: 7010,
      login: "gate-trial",
      accountType: "Organization",
      repositories: [{ id: 101, fullName: "Gate-Trial/Allowed", private: true }],
    });
    expect(
      await resolveTenantForInstallation(db, {
        githubInstallationId: 7010,
        repo: "gate-trial/allowed",
      }),
    ).toEqual({ allowed: true, tenantId: trialTenant.id, status: "trial", githubRepoId: 101 });
    expect(
      await resolveTenantForInstallation(db, {
        githubInstallationId: 7010,
        repo: "gate-trial/other",
      }),
    ).toEqual({
      allowed: false,
      reason: "repository_not_listed",
      tenantId: trialTenant.id,
      status: "trial",
    });

    // When a tenant has no synced rows in tenant_repositories (e.g. "all" repos without payload),
    // any repo on the active tenant is permitted.
    const allReposTenant = await upsertTenantFromInstallation(db, {
      githubInstallationId: 7011,
      login: "gate-all",
      accountType: "Organization",
    });
    await db
      .update(tenants)
      .set({ plan: "pro", status: "active" })
      .where(eq(tenants.id, allReposTenant.id));
    expect(
      await resolveTenantForInstallation(db, {
        githubInstallationId: 7011,
        repo: "gate-all/anything",
      }),
    ).toEqual({ allowed: true, tenantId: allReposTenant.id, status: "active" });

    // Suspended, pending, and deleted tenants are rejected with inactive_tenant.
    await updateTenantLifecycleStatus(db, { githubInstallationId: 7010, action: "suspend" });
    expect(
      await resolveTenantForInstallation(db, {
        githubInstallationId: 7010,
        repo: "gate-trial/allowed",
      }),
    ).toEqual({
      allowed: false,
      reason: "inactive_tenant",
      tenantId: trialTenant.id,
      status: "suspended",
    });

    const pendingTenant = await upsertTenantFromInstallation(db, {
      githubInstallationId: 7012,
      login: "gate-pending",
      accountType: "User",
      initialStatus: "pending",
    });
    expect(await resolveTenantForInstallation(db, { githubInstallationId: 7012 })).toEqual({
      allowed: false,
      reason: "inactive_tenant",
      tenantId: pendingTenant.id,
      status: "pending",
    });

    const activeList = await listActiveInstallationTenants(db);
    expect(activeList.some((row) => row.githubInstallationId === 7011)).toBe(true);
    expect(activeList.some((row) => row.githubInstallationId === 7010)).toBe(false);
    expect(activeList.some((row) => row.githubInstallationId === 7012)).toBe(false);
  });

  it("toggles tenant_repositories.enabled cleanly and enforces it in resolveTenantForInstallation", async () => {
    const { setTenantRepositoriesEnabled, listTenantOpenPullRequests, findTenantById } =
      await import("./tenants.js");
    const { pullRequestDispatches, pullRequests } = await import("./schema.js");
    const tenant = await upsertTenantFromInstallation(db, {
      githubInstallationId: 7020,
      login: "toggle-org",
      accountType: "Organization",
      repositories: [
        { id: 201, fullName: "toggle-org/api", private: true },
        { id: 202, fullName: "toggle-org/web", private: false },
      ],
    });
    expect((await findTenantById(db, tenant.id))?.login).toBe("toggle-org");

    const updated = await setTenantRepositoriesEnabled(db, tenant.id, [
      { repo: "toggle-org/api", enabled: true },
      { repo: "toggle-org/web", enabled: false },
      // Cross-tenant/unknown repo update must be ignored cleanly.
      { repo: "other-org/secret", enabled: false },
    ]);
    expect(updated.map((row) => ({ repo: row.repo, enabled: row.enabled }))).toEqual([
      { repo: "toggle-org/api", enabled: true },
      { repo: "toggle-org/web", enabled: false },
    ]);

    expect(
      (
        await resolveTenantForInstallation(db, {
          githubInstallationId: 7020,
          repo: "toggle-org/api",
        })
      ).allowed,
    ).toBe(true);
    expect(
      await resolveTenantForInstallation(db, {
        githubInstallationId: 7020,
        repo: "toggle-org/web",
      }),
    ).toMatchObject({ allowed: false, reason: "repository_disabled" });

    // Seed an open PR on api and a closed PR on api, verify listTenantOpenPullRequests skips closed & disabled repos.
    await db.insert(pullRequests).values([
      {
        tenantId: tenant.id,
        installationId: 7020,
        repo: "toggle-org/api",
        number: 11,
        author: "alice",
        headSha: "a".repeat(40),
        baseSha: "0".repeat(40),
      },
      {
        tenantId: tenant.id,
        installationId: 7020,
        repo: "toggle-org/api",
        number: 12,
        author: "bob",
        headSha: "b".repeat(40),
        baseSha: "0".repeat(40),
      },
    ]);
    await db.insert(pullRequestDispatches).values({
      tenantId: tenant.id,
      repo: "toggle-org/api",
      number: 12,
      lastEventAt: new Date("2026-12-12T00:00:00Z"),
      closedAt: new Date("2026-12-12T00:01:00Z"),
    });
    const open = await listTenantOpenPullRequests(db, tenant.id, ["toggle-org/api"]);
    expect(open.map((p) => `${p.repo}#${p.prNumber}`)).toEqual(["toggle-org/api#11"]);

    // Redelivered installation.created or installation_repositories.added sync must preserve enabled=false.
    await upsertTenantFromInstallation(db, {
      githubInstallationId: 7020,
      login: "toggle-org",
      accountType: "Organization",
      repositories: [
        { id: 201, fullName: "toggle-org/api", private: true },
        { id: 202, fullName: "toggle-org/web", private: false },
      ],
    });
    await syncInstallationRepositories(db, {
      githubInstallationId: 7020,
      added: [{ id: 202, fullName: "toggle-org/web", private: false }],
    });
    expect(
      (await listTenantRepositories(db, tenant.id)).map((r) => ({
        repo: r.repo,
        enabled: r.enabled,
      })),
    ).toEqual([
      { repo: "toggle-org/api", enabled: true },
      { repo: "toggle-org/web", enabled: false },
    ]);

    // Removing from installation and later re-adding starts fresh with enabled=true.
    await syncInstallationRepositories(db, {
      githubInstallationId: 7020,
      removed: ["toggle-org/web"],
    });
    await syncInstallationRepositories(db, {
      githubInstallationId: 7020,
      added: [{ id: 202, fullName: "toggle-org/web", private: false }],
    });
    expect(
      (await listTenantRepositories(db, tenant.id)).map((r) => ({
        repo: r.repo,
        enabled: r.enabled,
      })),
    ).toEqual([
      { repo: "toggle-org/api", enabled: true },
      { repo: "toggle-org/web", enabled: true },
    ]);
  });
});

describe("a renamed repository at the gate (NIC-2501)", () => {
  const listed = new Date("2026-12-20T10:00:00Z");
  const after = (minutes: number) => new Date(listed.getTime() + minutes * 60_000);
  let installation = 7500;

  async function install(...repositories: { id?: number; fullName: string }[]) {
    installation += 1;
    const githubInstallationId = installation;
    const tenant = await upsertTenantFromInstallation(
      db,
      { githubInstallationId, login: "old", accountType: "Organization", repositories },
      () => listed,
    );
    const gate = (repo: string, githubRepoId?: number, eventAt?: Date) =>
      resolveTenantForInstallation(db, {
        githubInstallationId,
        repo,
        ...(githubRepoId === undefined ? {} : { githubRepoId }),
        ...(eventAt === undefined ? {} : { eventAt }),
      });
    const rows = async () =>
      (await listTenantRepositories(db, tenant.id)).map(
        (row) => `${row.repo} ${row.githubRepoId} ${row.enabled ? "on" : "off"}`,
      );
    const sync = (fullName: string, id: number) =>
      syncInstallationRepositories(db, { githubInstallationId, added: [{ id, fullName }] }, () =>
        after(1),
      );
    const turn = (repo: string, enabled: boolean) =>
      setTenantRepositoriesEnabled(db, tenant.id, [{ repo, enabled }], listed);
    const allowed = { allowed: true, tenantId: tenant.id, status: "trial", githubRepoId: 1 };
    return { tenant, gate, rows, sync, turn, allowed };
  }

  it("follows an organization's rename and one repository's", async () => {
    const t = await install({ id: 1, fullName: "old/a" }, { id: 2, fullName: "old/b" });
    expect(await t.gate("New/A", 1, after(5))).toEqual(t.allowed);
    expect(await t.rows()).toEqual(["new/a 1 on", "old/b 2 on"]);
    expect(await t.gate("new/c", 2, after(6))).toEqual({ ...t.allowed, githubRepoId: 2 });
    expect(await t.rows()).toEqual(["new/a 1 on", "new/c 2 on"]);
  });

  it("keeps a repository that was turned off, off", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await t.turn("old/a", false);
    // An installation event that lists the new name first doesn't turn it on.
    await t.sync("old/z", 1);
    expect(await t.rows()).toEqual(["old/a 1 off"]);
    expect(await t.gate("old/z", 1, after(5))).toMatchObject({ reason: "repository_disabled" });
    expect(await t.rows()).toEqual(["old/z 1 off"]);
  });

  it("makes one row, on only if both were, of two that an earlier version left", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await t.turn("old/a", false);
    await db.insert(tenantRepositories).values({
      tenantId: t.tenant.id,
      repo: "old/z",
      githubRepoId: 1,
      updatedAt: listed,
    });
    // Off as long as one of them is, moved or not.
    expect(await t.gate("old/z", 1)).toMatchObject({ reason: "repository_disabled" });
    expect(await t.gate("old/z", 1, after(5))).toMatchObject({ reason: "repository_disabled" });
    expect(await t.rows()).toEqual(["old/z 1 off"]);
  });

  it("takes the row with the new name when that has no ID, and gives it the ID", async () => {
    const t = await install({ id: 1, fullName: "old/a" }, { fullName: "old/z" });
    expect(await t.gate("old/z", 1, after(5))).toMatchObject({ allowed: true });
    expect(await t.rows()).toEqual(["old/z 1 on"]);
    // It's that repository's from here on.
    expect(await t.gate("old/y", 1, after(6))).toMatchObject({ allowed: true });
    expect(await t.rows()).toEqual(["old/y 1 on"]);
  });

  it("moves two rows of one ID only on an event newer than both, and makes them one", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await db.insert(tenantRepositories).values({
      tenantId: t.tenant.id,
      repo: "old/b",
      githubRepoId: 1,
      updatedAt: after(3),
    });
    for (const minutes of [2, 3]) {
      expect(await t.gate("old/z", 1, after(minutes))).toMatchObject({ repo: "old/b" });
      expect(await t.rows()).toEqual(["old/a 1 on", "old/b 1 on"]);
    }
    expect(await t.gate("old/z", 1, after(4))).toMatchObject({ allowed: true });
    expect(await t.rows()).toEqual(["old/z 1 on"]);
  });

  it("handles a late event with the old name under the new one, and moves nothing back", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    await t.gate("old/z", 1, after(5));
    expect(await t.gate("old/a", 1, after(4))).toEqual({ ...t.allowed, repo: "old/z" });
    // A redelivered status has no time of its own.
    expect(await t.gate("old/a", 1)).toEqual({ ...t.allowed, repo: "old/z" });
    await t.sync("old/a", 1);
    expect(await t.rows()).toEqual(["old/z 1 on"]);
    // Renamed back: an event since then does move it.
    expect(await t.gate("old/a", 1, after(9))).toEqual(t.allowed);
    expect(await t.rows()).toEqual(["old/a 1 on"]);
  });

  it("goes by the stored name until an event with a time moves it", async () => {
    const t = await install({ id: 1, fullName: "old/a" });
    expect(await t.gate("old/z", 1)).toEqual({ ...t.allowed, repo: "old/a" });
    expect(await t.rows()).toEqual(["old/a 1 on"]);
  });

  it("takes no other repository's row", async () => {
    const t = await install({ id: 1, fullName: "old/a" }, { id: 2, fullName: "old/b" });
    await t.turn("old/b", false);
    // `a` is named `b` now, and `b` has another name we haven't heard of.
    expect(await t.gate("old/b", 1, after(5))).toEqual({ ...t.allowed, repo: "old/a" });
    expect(await t.gate("old/c", 2, after(6))).toMatchObject({ reason: "repository_disabled" });
    expect(await t.gate("old/b", 1, after(7))).toEqual(t.allowed);
    expect(await t.rows()).toEqual(["old/b 1 on", "old/c 2 off"]);
  });

  it("matches the ID only in the installation's own tenant", async () => {
    const a = await install({ id: 1, fullName: "old/a" });
    const b = await install({ id: 9, fullName: "other/x" });
    expect(await b.gate("other/a", 1, after(5))).toMatchObject({
      allowed: false,
      reason: "repository_not_listed",
      tenantId: b.tenant.id,
    });
    expect(await a.rows()).toEqual(["old/a 1 on"]);
    expect(await b.rows()).toEqual(["other/x 9 on"]);
  });
});
