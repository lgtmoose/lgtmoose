import { describe, expect, it } from "vitest";

import { createSlackResponder } from "./respond.js";

describe("createSlackResponder (NIC-1891)", () => {
  function recorder(status = 200) {
    const sent: { url: string; body: unknown }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string) });
      return new Response("ok", { status });
    }) as unknown as typeof globalThis.fetch;
    return { sent, fetch };
  }

  it("replaces the card, or tells only the clicker", async () => {
    const { sent, fetch } = recorder();
    const respond = createSlackResponder({ timeoutMs: 1000, fetch });
    await respond("https://hooks.slack.com/a", {
      kind: "replace",
      message: { text: "Denied", blocks: [] },
    });
    await respond("https://hooks.slack.com/a", { kind: "tell-clicker", text: "No" });
    expect(sent.map((s) => s.body)).toEqual([
      { replace_original: true, text: "Denied", blocks: [] },
      { response_type: "ephemeral", replace_original: false, text: "No" },
    ]);
  });

  it("throws when Slack doesn't answer 200", async () => {
    const respond = createSlackResponder({ timeoutMs: 1000, fetch: recorder(404).fetch });
    await expect(
      respond("https://hooks.slack.com/a", { kind: "tell-clicker", text: "No" }),
    ).rejects.toThrow("Slack answered 404");
  });
});
