import { describe, expect, it } from "vitest";
import {
  handoffContext,
  handoffKey,
  parseKmsHandoff,
  personRefreshKey,
  kmsHandoffBody,
  newHandoffKey,
  sealHandoff,
} from "./handoff.js";
import {
  DEFAULT_TENANT_ID,
  assertTenantPrefix,
  encodeKmsEncryptionContext,
  scopeArtifactKey,
  tenantEncryptionContext,
  tenantKeyPrefix,
} from "./tenant-keys.js";
import { headKeys, runKeys, tenantHeadKeys, tenantRunKeys } from "./workflow.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const SHA = "a".repeat(40);

describe("tenant S3 key helpers (NIC-1549)", () => {
  it("keeps self-hosted keys unprefixed for undefined and DEFAULT_TENANT_ID", () => {
    expect(tenantKeyPrefix()).toBe("");
    expect(tenantKeyPrefix(DEFAULT_TENANT_ID)).toBe("");
    expect(scopeArtifactKey(undefined, "runs/r1/prepared.json")).toBe("runs/r1/prepared.json");
    expect(scopeArtifactKey(DEFAULT_TENANT_ID, "reports/feedback/latest.json")).toBe(
      "reports/feedback/latest.json",
    );
    expect(runKeys(RUN_ID, DEFAULT_TENANT_ID).checkout).toBe(`runs/${RUN_ID}/checkout.tar.gz`);
    expect(headKeys("Acme/Shop", 7, SHA, DEFAULT_TENANT_ID).verifyPlan).toBe(
      `runs/heads/acme/shop/7/${SHA}/verify-plan.json`,
    );
  });

  it("namespaces all tenant artifacts under tenants/<lowercase-uuid>/", () => {
    expect(tenantKeyPrefix(TENANT_A.toUpperCase())).toBe(`tenants/${TENANT_A}/`);

    const keysA = tenantRunKeys(TENANT_A.toUpperCase(), RUN_ID);
    const keysB = tenantRunKeys(TENANT_B, RUN_ID);
    expect(keysA.checkout).toBe(`tenants/${TENANT_A}/runs/${RUN_ID}/checkout.tar.gz`);
    expect(keysA.batchInput(0)).toBe(`tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/input.json`);
    expect(keysA.batchOutput(0)).toBe(`tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/output.json`);
    expect(keysA.batchTranscript(0, "transcripts/t/1.jsonl")).toBe(
      `tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/transcripts/t/1.jsonl`,
    );
    expect(keysA.checkout).not.toBe(keysB.checkout);

    const headsA = tenantHeadKeys(TENANT_A, "Acme/Shop", 7, SHA);
    const headsB = tenantHeadKeys(TENANT_B, "Acme/Shop", 7, SHA);
    expect(headsA.verifyPlan).toBe(
      `tenants/${TENANT_A}/runs/heads/acme/shop/7/${SHA}/verify-plan.json`,
    );
    expect(headsA.verifyPlan).not.toBe(headsB.verifyPlan);

    expect(handoffKey(RUN_ID, 1, "claude-personal", TENANT_A)).toBe(
      `tenants/${TENANT_A}/credentials/handoffs/${RUN_ID}/1-claude-personal`,
    );
    expect(personRefreshKey(RUN_ID, 1, "codex", TENANT_A)).toBe(
      `tenants/${TENANT_A}/credentials/refresh/${RUN_ID}/1-codex`,
    );
  });

  it("scopes relative keys idempotently and rejects cross-tenant or traversal keys", () => {
    expect(scopeArtifactKey(TENANT_A, "reports/feedback/latest.json")).toBe(
      `tenants/${TENANT_A}/reports/feedback/latest.json`,
    );
    expect(scopeArtifactKey(TENANT_A, `tenants/${TENANT_A}/runs/${RUN_ID}/prepared.json`)).toBe(
      `tenants/${TENANT_A}/runs/${RUN_ID}/prepared.json`,
    );

    // Cross-tenant access fails closed.
    expect(() =>
      scopeArtifactKey(TENANT_A, `tenants/${TENANT_B}/runs/${RUN_ID}/prepared.json`),
    ).toThrow(/another tenant/);
    expect(() =>
      scopeArtifactKey(DEFAULT_TENANT_ID, `tenants/${TENANT_A}/runs/${RUN_ID}/prepared.json`),
    ).toThrow(/default tenant/);
    expect(() => scopeArtifactKey(TENANT_A, `tenants/${TENANT_A}/`)).toThrow();
    expect(() => scopeArtifactKey(TENANT_A, `tenants/${TENANT_A}/tenants/${TENANT_B}/x`)).toThrow();

    // Traversal, empty segments, leading/trailing slashes, backslashes, and bad tenant IDs fail.
    for (const badKey of [
      "",
      "/runs/a",
      "runs/a/",
      "runs//a",
      "runs/../other",
      "./runs/a",
      "runs\\a",
      "runs/\0a",
    ]) {
      expect(() => scopeArtifactKey(TENANT_A, badKey)).toThrow();
      expect(() => scopeArtifactKey(DEFAULT_TENANT_ID, badKey)).toThrow();
    }
    for (const badTenant of ["", "not-a-uuid", "../other", `${TENANT_A}/../${TENANT_B}`]) {
      expect(() => tenantKeyPrefix(badTenant)).toThrow(/Invalid tenant ID/);
      expect(() => scopeArtifactKey(badTenant, "runs/a")).toThrow(/Invalid tenant ID/);
    }
  });

  it("validates and scopes prefixes for listing/cleanup", () => {
    expect(assertTenantPrefix(DEFAULT_TENANT_ID, "")).toBe("");
    expect(assertTenantPrefix(DEFAULT_TENANT_ID, "requests/learnings-bootstrap/")).toBe(
      "requests/learnings-bootstrap/",
    );
    expect(assertTenantPrefix(TENANT_A, "")).toBe(`tenants/${TENANT_A}/`);
    expect(assertTenantPrefix(TENANT_A, "requests/learnings-bootstrap/")).toBe(
      `tenants/${TENANT_A}/requests/learnings-bootstrap/`,
    );
    expect(assertTenantPrefix(TENANT_A, `tenants/${TENANT_A}/runs/`)).toBe(
      `tenants/${TENANT_A}/runs/`,
    );
    expect(() => assertTenantPrefix(TENANT_A, `tenants/${TENANT_B}/runs/`)).toThrow(
      /another tenant/,
    );
    expect(() => assertTenantPrefix(DEFAULT_TENANT_ID, `tenants/${TENANT_A}/runs/`)).toThrow(
      /default tenant/,
    );
    expect(() => assertTenantPrefix(TENANT_A, "../other/")).toThrow();
  });

  it("builds tenant KMS encryption context and handoff context", () => {
    const ctx = tenantEncryptionContext(TENANT_A.toUpperCase());
    expect(ctx).toEqual({ tenant_id: TENANT_A });
    expect(
      JSON.parse(Buffer.from(encodeKmsEncryptionContext(ctx), "base64").toString("utf8")),
    ).toEqual({
      tenant_id: TENANT_A,
    });

    expect(handoffContext(RUN_ID, 2, 7, "codex")).toEqual({
      run: RUN_ID,
      batch: "2",
      person: "7",
      provider: "codex",
    });
    expect(handoffContext(RUN_ID, 2, 7, "codex", DEFAULT_TENANT_ID)).toEqual({
      run: RUN_ID,
      batch: "2",
      person: "7",
      provider: "codex",
    });

    const tenantCtx = handoffContext(RUN_ID, 2, 7, "codex", TENANT_A.toUpperCase());
    expect(tenantCtx).toEqual({
      run: RUN_ID,
      batch: "2",
      person: "7",
      provider: "codex",
      tenant_id: TENANT_A,
    });
    const sealed = sealHandoff("secret", newHandoffKey(), {
      runId: RUN_ID,
      index: 2,
      providerId: "codex",
    });
    const parsed = parseKmsHandoff(kmsHandoffBody(new Uint8Array(64), tenantCtx, sealed), {
      runId: RUN_ID,
      index: 2,
    });
    expect(parsed.context).toEqual(tenantCtx);
  });

  it("classifies code-bearing tenant S3 keys vs preserved feedback, export, and non-tenant keys (NIC-1070)", async () => {
    const { classifyTenantArtifactKey, isCodeBearingArtifactKey } =
      await import("./tenant-keys.js");
    const codeBearing = [
      `tenants/${TENANT_A}/runs/${RUN_ID}/prepared.json`,
      `tenants/${TENANT_A}/runs/${RUN_ID}/checkout.tar.gz`,
      `tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/input.json`,
      `tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/output.json`,
      `tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/urls.json`,
      `tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/attempts/0.json`,
      `tenants/${TENANT_A}/runs/${RUN_ID}/batches/0/transcripts/codex/1.jsonl`,
      `tenants/${TENANT_A}/checkouts/sha.tar.gz`,
      `tenants/${TENANT_A}/inputs/batch-0.json`,
      `tenants/${TENANT_A}/transcripts/t.jsonl`,
      `tenants/${TENANT_A}/batches/0/output.json`,
      `tenants/${TENANT_A}/handoffs/run-1/0-codex`,
      `tenants/${TENANT_A}/credentials/handoffs/${RUN_ID}/0-codex`,
      `tenants/${TENANT_A}/verify/run-1/snapshot.tar.gz`,
    ];
    for (const key of codeBearing) {
      expect(isCodeBearingArtifactKey(key), key).toBe(true);
      expect(classifyTenantArtifactKey(key), key).toMatchObject({
        scoped: true,
        tenantId: TENANT_A,
        codeBearing: true,
        category: "code_bearing",
      });
    }

    const preserved = [
      `tenants/${TENANT_A}/feedback/report.json`,
      `tenants/${TENANT_A}/reports/feedback/latest.json`,
      `tenants/${TENANT_A}/exports/exp-1.json`,
      `tenants/${TENANT_A}/credentials/refresh/${RUN_ID}/0-codex`,
      `tenants/${TENANT_A}/credentials/person-leases/waited/r1`,
      `tenants/${TENANT_A}/requests/learnings-bootstrap/req.json`,
      `tenants/${TENANT_A}/bootstrap-requests/req.json`,
      `runs/${RUN_ID}/prepared.json`,
      `tenants/${DEFAULT_TENANT_ID}/runs/${RUN_ID}/prepared.json`,
      "tenants/not-a-uuid/runs/a/input.json",
    ];
    for (const key of preserved) {
      expect(isCodeBearingArtifactKey(key), key).toBe(false);
    }
  });
});
