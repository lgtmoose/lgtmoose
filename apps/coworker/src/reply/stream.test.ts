import { describe, expect, it } from "vitest";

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
  it("shows the text so far while the labels read allow the thread", async () => {
    const { s, shown } = stream();

    s.push("LIN-1 is ", []);
    await settle();
    s.push("about login.", [workspaceLabel]);
    await s.finish();

    expect(shown).toEqual(["LIN-1 is", "LIN-1 is about login."]);
  });

  it("stops for good once a label the thread may not read was read", async () => {
    const { s, shown } = stream();

    s.push("Checking. ", []);
    await settle();
    s.push("Your balance is 12.", [anaOnly]);
    await settle();
    s.push(" More.", []);
    await s.finish();

    expect(shown).toEqual(["Checking."]);
    expect(s.stopped).toBe(true);
  });

  it("filters links with the labels read, and waits for an unclosed link", async () => {
    const { s, shown } = stream();

    s.push("See <https://github.com/o/r|the PR", [untrusted]);
    await settle();
    s.push("> now.", [untrusted]);
    await s.finish();

    expect(shown).toEqual(["See", "See the PR (link to `github.com` removed) now."]);
  });

  it("keeps a link to an allowed host when everything read is trusted", async () => {
    const { s, shown } = stream();

    s.push("See <https://github.com/o/r|the PR>.", [workspaceLabel]);
    await s.finish();

    expect(shown).toEqual(["See <https://github.com/o/r|the PR>."]);
  });

  it("stops once the text passes one message's length", async () => {
    const { s, shown } = stream();

    s.push("a".repeat(MAX_REPLY_CHARS), []);
    await settle();
    s.push("b", []);
    await s.finish();

    expect(shown).toHaveLength(1);
    expect(s.stopped).toBe(true);
  });

  it("waits the least interval between previews", async () => {
    const { s, shown, tick } = stream({ minIntervalMs: 1000 });

    s.push("One.", []);
    await settle();
    tick(500);
    s.push(" Two.", []);
    await settle();
    tick(500);
    s.push(" Three.", []);
    await s.finish();

    expect(shown).toEqual(["One.", "One. Two. Three."]);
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
    const done = s.finish().then(() => {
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
    await s.finish();

    expect(shown).toEqual(["One. Two."]);
  });

  it("shows nothing after finish", async () => {
    const { s, shown } = stream();

    await s.finish();
    s.push("Late.", []);
    await settle();

    expect(shown).toEqual([]);
  });
});
