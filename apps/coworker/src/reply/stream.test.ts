import { afterEach, describe, expect, it, vi } from "vitest";

import type { AudienceMember, Label, Principal } from "../contracts/index.js";
import type { SlackReply } from "../links/index.js";
import { MAX_REPLY_CHARS } from "../loop/index.js";
import { createDecide } from "../policy/index.js";
import { ReplyStream, type ReplyStreamInput } from "./index.js";

const decide = createDecide({ linkHosts: ["github.com"] });
const slack = { platform: "slack", workspaceId: "T1" } as const;
const ana: Principal = { personId: "p-ana", chat: { ...slack, userId: "U1" } };
const member = (personId: string): AudienceMember => ({
  personId,
  workspace: slack,
  guest: false,
  readableResources: [],
});

const workspaceLabel: Label = {
  source: "linear",
  readers: { kind: "workspace", workspace: slack },
  trusted: true,
};
const untrusted: Label = { ...workspaceLabel, source: "sentry", trusted: false };
const anaOnly: Label = {
  source: "partake",
  readers: { kind: "people", personIds: ["p-ana"] },
  trusted: true,
};

function stream(overrides: Partial<ReplyStreamInput> = {}) {
  const shown: string[] = [];
  let clock = 0;
  const s = new ReplyStream({
    principal: ana,
    channelId: "C1",
    threadId: "1.0",
    audience: [member("p-ana"), member("p-ben")],
    decide,
    minIntervalMs: 0,
    now: () => clock,
    show: async (preview: SlackReply) => {
      shown.push(preview.text);
    },
    ...overrides,
  });
  const tick = (ms: number) => {
    clock += ms;
  };
  return { s, shown, tick };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ReplyStream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the text so far while the labels read allow the thread", async () => {
    const { s, shown } = stream();

    s.push("LIN-1 is ", []);
    await settle();
    s.push("about login.", [workspaceLabel]);
    await s.finish(1000);

    expect(shown).toEqual(["LIN-1 is", "LIN-1 is about login."]);
  });

  it("stops for good once a label the thread may not read was read", async () => {
    const { s, shown } = stream();

    s.push("Checking. ", []);
    await settle();
    s.push("Your balance is 12.", [anaOnly]);
    await settle();
    s.push(" More.", []);
    await s.finish(1000);

    expect(shown).toEqual(["Checking."]);
    expect(s.stopped).toBe(true);
  });

  it("filters links with the labels read, and waits for an unclosed link", async () => {
    const { s, shown } = stream();

    s.push("See <https://github.com/o/r|the PR", [untrusted]);
    await settle();
    s.push("> now.", [untrusted]);
    await s.finish(1000);

    expect(shown).toEqual(["See", "See the PR (link to `github.com` removed) now."]);
  });

  it("keeps a link to an allowed host when everything read is trusted", async () => {
    const { s, shown } = stream();

    s.push("See <https://github.com/o/r|the PR>.", [workspaceLabel]);
    await s.finish(1000);

    expect(shown).toEqual(["See <https://github.com/o/r|the PR>."]);
  });

  it("stops once the text passes one message's length", async () => {
    const { s, shown } = stream();

    s.push("a".repeat(MAX_REPLY_CHARS), []);
    await settle();
    s.push("b", []);
    await s.finish(1000);

    expect(shown).toHaveLength(1);
    expect(s.stopped).toBe(true);
  });

  it("waits the least interval between previews, then shows the text that waited", async () => {
    vi.useFakeTimers();
    const { s, shown } = stream({ minIntervalMs: 1000, now: () => Date.now() });

    s.push("One.", []);
    await vi.advanceTimersByTimeAsync(500);
    s.push(" Two.", []);
    s.push(" Three.", []);
    expect(shown).toEqual(["One."]);
    await vi.advanceTimersByTimeAsync(500);
    await s.finish(1000);

    expect(shown).toEqual(["One.", "One. Two. Three."]);
  });

  it("shows text that arrived while a preview was in flight once it settles", async () => {
    let release = () => {};
    const shown: string[] = [];
    const { s } = stream({
      show: (preview) =>
        new Promise<void>((resolve) => {
          shown.push(preview.text);
          release = resolve;
        }),
    });

    s.push("One.", []);
    s.push(" Two.", []);
    release();
    await settle();
    release();
    await s.finish(1000);

    expect(shown).toEqual(["One.", "One. Two."]);
  });

  it("stops waiting for a preview that never settles after the time given", async () => {
    vi.useFakeTimers();
    const { s } = stream({ show: () => new Promise<void>(() => {}) });

    s.push("One.", []);
    const done = s.finish(5000);
    await vi.advanceTimersByTimeAsync(5000);

    await expect(done).resolves.toBeUndefined();
  });

  it("holds back only a `<` that may start a link", async () => {
    const { s, shown } = stream();

    s.push("If x < 10 or a<b then <htt", []);
    await s.finish(1000);

    expect(shown).toEqual(["If x &lt; 10 or a&lt;b then"]);
  });

  it("sends no preview while one is in flight, and finish waits for it", async () => {
    let release = () => {};
    const shown: string[] = [];
    const { s } = stream({
      show: (preview) =>
        new Promise<void>((resolve) => {
          shown.push(preview.text);
          release = resolve;
        }),
    });

    s.push("One.", []);
    s.push(" Two.", []);
    let finished = false;
    const done = s.finish(1000).then(() => {
      finished = true;
    });
    await settle();
    expect(finished).toBe(false);
    release();
    await done;

    expect(shown).toEqual(["One."]);
  });

  it("keeps going after a preview fails to post", async () => {
    let fail = true;
    const shown: string[] = [];
    const { s } = stream({
      show: async (preview) => {
        if (fail) {
          fail = false;
          throw new Error("rate limited");
        }
        shown.push(preview.text);
      },
    });

    s.push("One.", []);
    await settle();
    s.push(" Two.", []);
    await s.finish(1000);

    expect(shown).toEqual(["One. Two."]);
  });

  it("shows nothing after finish", async () => {
    const { s, shown } = stream();

    await s.finish(1000);
    s.push("Late.", []);
    await settle();

    expect(shown).toEqual([]);
  });
});
