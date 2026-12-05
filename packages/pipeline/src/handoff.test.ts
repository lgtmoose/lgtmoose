import { LEGACY_PERSONAL_PROVIDER_ID, MAX_PERSON_CREDENTIAL_BYTES } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import {
  HANDOFF_PREFIX,
  PERSON_REFRESH_PREFIX,
  handoffContext,
  handoffKey,
  legacyHandoffKey,
  handoffPayload,
  kmsHandoffBody,
  newHandoffKey,
  openHandoff,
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

  it("reads a version 2 body only for the personal Claude provider", () => {
    const body = JSON.stringify({
      version: 2,
      context: { run: RUN, batch: "2", person: "7" },
      ciphertext: Buffer.from("blob").toString("base64"),
    });
    const batch = { runId: RUN, index: 2 };
    expect(parseKmsHandoff(body, batch, LEGACY_PERSONAL_PROVIDER_ID)).toMatchObject({
      version: 2,
      context: { run: RUN, batch: "2", person: "7" },
    });
    expect(() => parseKmsHandoff(body, batch, "codex")).toThrow("isn't a KMS-sealed handoff");
    expect(() => parseKmsHandoff(body, batch)).toThrow("isn't a KMS-sealed handoff");
    expect(() =>
      parseKmsHandoff(body, { runId: RUN, index: 3 }, LEGACY_PERSONAL_PROVIDER_ID),
    ).toThrow("another batch");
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
      expect(opened.version === 3 && opened.sealed).toBe(sealed);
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
    // Where an older broker wrote it.
    expect(legacyHandoffKey(RUN, 4)).toBe(`${HANDOFF_PREFIX}${RUN}/4.json`);
  });
});
