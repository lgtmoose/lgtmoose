import { describe, expect, it } from "vitest";
import { HANDOFF_PREFIX, handoffKey, newHandoffKey, openHandoff, sealHandoff } from "./handoff.js";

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

  it("uses a fresh key and IV every time", () => {
    const a = newHandoffKey();
    expect(a).not.toBe(newHandoffKey());
    expect(sealHandoff(TOKEN, a, { runId: RUN, index: 0, providerId: "claude" })).not.toBe(
      sealHandoff(TOKEN, a, { runId: RUN, index: 0, providerId: "claude" }),
    );
  });

  it("keeps handoffs outside runs/, one per batch", () => {
    expect(handoffKey(RUN, 4)).toBe(`${HANDOFF_PREFIX}${RUN}/4.json`);
    expect(HANDOFF_PREFIX.startsWith("runs/")).toBe(false);
    expect(() => handoffKey("../x", 0)).toThrow();
    expect(() => handoffKey(RUN, -1)).toThrow();
  });
});
