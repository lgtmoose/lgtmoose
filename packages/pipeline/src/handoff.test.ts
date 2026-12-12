import { MAX_PERSON_CREDENTIAL_BYTES } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import {
  HANDOFF_PREFIX,
  PERSON_REFRESH_PREFIX,
  byoHandoffContext,
  byoHandoffPayload,
  byoKmsHandoffBody,
  handoffContext,
  handoffKey,
  handoffPayload,
  kmsHandoffBody,
  newHandoffKey,
  openHandoff,
  parseByoHandoffPayload,
  parseByoKmsHandoff,
  parseHandoffPayload,
  parseKmsHandoff,
  personRefreshKey,
  sealHandoff,
} from "./handoff.js";

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
const TOKEN = "sk-ant-oat01-PERSONAL-SECRET-TOKEN";

describe("credential handoff (NIC-1230)", () => {
  it("seals a token so only its key opens it, for its own batch", () => {
    const key = newHandoffKey();
    const sealed = sealHandoff(TOKEN, key, { runId: RUN, index: 2, providerId: "claude" });
    // The object alone never holds the token, in any form.
    expect(sealed).not.toContain(TOKEN);
    expect(sealed).not.toContain(Buffer.from(TOKEN).toString("base64"));
    expect(sealed).not.toContain(key);
    expect(openHandoff(sealed, key, { runId: RUN, index: 2, providerId: "claude" })).toBe(TOKEN);
  });

  it("refuses another key, another batch, and an altered object, without quoting either", () => {
    const key = newHandoffKey();
    const sealed = sealHandoff(TOKEN, key, { runId: RUN, index: 2, providerId: "claude" });
    const tries = [
      () => openHandoff(sealed, newHandoffKey(), { runId: RUN, index: 2, providerId: "claude" }),
      () => openHandoff(sealed, key, { runId: RUN, index: 3, providerId: "claude" }),
      () => {
        const parsed = JSON.parse(sealed) as { data: string };
        const flipped = `${parsed.data.startsWith("A") ? "B" : "A"}${parsed.data.slice(1)}`;
        return openHandoff(JSON.stringify({ ...parsed, data: flipped }), key, {
          runId: RUN,
          index: 2,
          providerId: "claude",
        });
      },
      // Sealed for one personal provider, it doesn't open for another.
      () => openHandoff(sealed, key, { runId: RUN, index: 2, providerId: "codex" }),
      () => openHandoff("not json", key, { runId: RUN, index: 2, providerId: "claude" }),
      () => openHandoff(sealed, "short", { runId: RUN, index: 2, providerId: "claude" }),
    ];
    for (const attempt of tries) {
      let message = "";
      try {
        attempt();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain(key);
    }
  });

  it("refuses a bare value, as a broker from before personal providers sealed it", () => {
    expect(() => parseHandoffPayload(TOKEN)).toThrow("aren't a credential");
  });

  it("refuses a version 2 body, sealed by a broker from before personal providers", () => {
    const body = JSON.stringify({
      version: 2,
      context: { run: RUN, batch: "2", person: "7" },
      ciphertext: Buffer.from("blob").toString("base64"),
    });
    expect(() => parseKmsHandoff(body, { runId: RUN, index: 2 })).toThrow(
      "isn't a KMS-sealed handoff",
    );
  });

  it("carries the largest value a person may store, however much JSON escapes it", () => {
    const batch = { runId: RUN, index: 2, providerId: "codex" };
    // Quotes take two characters each once escaped; a control character, six.
    for (const value of [
      '"'.repeat(MAX_PERSON_CREDENTIAL_BYTES),
      "\u0001".repeat(MAX_PERSON_CREDENTIAL_BYTES),
    ]) {
      const key = newHandoffKey();
      const sealed = sealHandoff(handoffPayload({ auth: "api-key", value }), key, batch);
      expect(parseHandoffPayload(openHandoff(sealed, key, batch)).value).toBe(value);
      // And in a KMS-sealed body.
      const body = kmsHandoffBody(new Uint8Array(200), handoffContext(RUN, 2, 7, "codex"), sealed);
      const opened = parseKmsHandoff(body, { runId: RUN, index: 2 });
      expect(opened.sealed).toBe(sealed);
    }
  });

  it("uses a fresh key and IV every time", () => {
    const a = newHandoffKey();
    expect(a).not.toBe(newHandoffKey());
    expect(sealHandoff(TOKEN, a, { runId: RUN, index: 0, providerId: "claude" })).not.toBe(
      sealHandoff(TOKEN, a, { runId: RUN, index: 0, providerId: "claude" }),
    );
  });

  it("keeps a person's refresh outside runs/, by provider, in a short name", () => {
    expect(personRefreshKey(RUN, 3, "codex")).toBe(`${PERSON_REFRESH_PREFIX}${RUN}/3-codex`);
    expect(PERSON_REFRESH_PREFIX.startsWith("runs/")).toBe(false);
    expect(personRefreshKey(RUN, 3, "codex")).not.toBe(personRefreshKey(RUN, 3, "grok"));
    // As docker compose names it in the container (`io/<name>`): the name past `io/` fits the
    // 100 bytes of one tar header's name field.
    const longest = personRefreshKey(RUN, 99, `c${"x".repeat(31)}`);
    expect(encodeURIComponent(longest).length).toBeLessThanOrEqual(100);
    expect(() => personRefreshKey(RUN, 3, "../x")).toThrow("Not a provider ID");
    expect(() => personRefreshKey(RUN, -1, "codex")).toThrow();
  });

  it("keeps handoffs outside runs/, one per batch and personal provider", () => {
    expect(handoffKey(RUN, 4, "codex")).toBe(`${HANDOFF_PREFIX}${RUN}/4-codex`);
    expect(handoffKey(RUN, 4, "codex")).not.toBe(handoffKey(RUN, 4, "claude-personal"));
    expect(HANDOFF_PREFIX.startsWith("runs/")).toBe(false);
    // Fits one tar header's name under docker compose, as the refresh key does.
    const longest = handoffKey(RUN, 99, `c${"x".repeat(31)}`);
    expect(encodeURIComponent(longest).length).toBeLessThanOrEqual(100);
    expect(() => handoffKey("../x", 0, "codex")).toThrow();
    expect(() => handoffKey(RUN, -1, "codex")).toThrow();
    expect(() => handoffKey(RUN, 0, "../x")).toThrow("Not a provider ID");
  });
});

describe("BYO credential handoff (NIC-1554 Part B)", () => {
  const TENANT = "11111111-1111-4111-8111-111111111111";

  it("seals and parses api-key and bedrock-sts payloads under { run, batch, tenant, provider }", () => {
    const key = newHandoffKey();
    const batch = { runId: RUN, index: 2, providerId: "claude" };
    const apiBody = byoHandoffPayload({
      kind: "api-key",
      auth: "api-key",
      value: "sk-ant-byo-123",
    });
    const sealedApi = sealHandoff(apiBody, key, batch);
    expect(sealedApi).not.toContain("sk-ant-byo-123");
    expect(parseByoHandoffPayload(openHandoff(sealedApi, key, batch))).toEqual({
      kind: "api-key",
      auth: "api-key",
      value: "sk-ant-byo-123",
    });

    const stsPayload = {
      kind: "bedrock-sts" as const,
      auth: "bedrock" as const,
      accessKeyId: "ASIATEST1234567890",
      secretAccessKey: "secret-key-xyz",
      sessionToken: "session-token-abc",
      region: "us-west-2",
    };
    const stsBatch = { runId: RUN, index: 3, providerId: "bedrock" };
    const sealedSts = sealHandoff(byoHandoffPayload(stsPayload), key, stsBatch);
    expect(sealedSts).not.toContain("secret-key-xyz");
    expect(sealedSts).not.toContain("session-token-abc");
    expect(parseByoHandoffPayload(openHandoff(sealedSts, key, stsBatch))).toEqual(stsPayload);

    const ctx = byoHandoffContext(RUN, 3, TENANT.toUpperCase(), "bedrock");
    expect(ctx).toEqual({ run: RUN, batch: "3", tenant: TENANT, provider: "bedrock" });
    const kmsBody = byoKmsHandoffBody(new Uint8Array([1, 2, 3]), ctx, sealedSts);
    const parsed = parseByoKmsHandoff(kmsBody, { runId: RUN, index: 3 });
    expect(parsed.context).toEqual(ctx);
    expect(parsed.sealed).toBe(sealedSts);
  });

  it("keeps personal and BYO KMS handoff formats strictly separated", () => {
    const key = newHandoffKey();
    const sealed = sealHandoff(handoffPayload({ auth: "api-key", value: "sk-personal" }), key, {
      runId: RUN,
      index: 1,
      providerId: "claude",
    });
    const personalBody = kmsHandoffBody(
      new Uint8Array([1, 2, 3]),
      handoffContext(RUN, 1, 7, "claude"),
      sealed,
    );
    expect(() => parseByoKmsHandoff(personalBody, { runId: RUN, index: 1 })).toThrow(
      "isn't a KMS-sealed handoff",
    );

    const byoSealed = sealHandoff(
      byoHandoffPayload({ kind: "api-key", auth: "api-key", value: "sk-byo" }),
      key,
      { runId: RUN, index: 1, providerId: "claude" },
    );
    const byoBody = byoKmsHandoffBody(
      new Uint8Array([1, 2, 3]),
      byoHandoffContext(RUN, 1, TENANT, "claude"),
      byoSealed,
    );
    expect(() => parseKmsHandoff(byoBody, { runId: RUN, index: 1 })).toThrow(
      "isn't a KMS-sealed handoff",
    );
    expect(() => parseByoKmsHandoff(byoBody, { runId: RUN, index: 2 })).toThrow("another batch");
    expect(() => parseByoHandoffPayload(handoffPayload({ auth: "api-key", value: "x" }))).toThrow(
      "aren't a BYO credential",
    );
    expect(() =>
      byoHandoffPayload({
        kind: "bedrock-sts",
        auth: "bedrock",
        accessKeyId: "AKIA123",
        secretAccessKey: "sec",
        sessionToken: "tok",
        region: "not-a-region!",
      }),
    ).toThrow();
  });
});
