import { describe, expect, it } from "vitest";
import { admit, type Asker, type ChannelState } from "./admission.js";

const home = { platform: "slack", workspaceId: "T1" } as const;
const staff: Asker = { account: { ...home, userId: "U1" }, guest: false };
const open: ChannelState = { shared: false, paused: false };

describe("admit", () => {
  it("takes a question from staff in an ordinary channel", () => {
    expect(admit(home, staff, open)).toEqual({ admit: true });
  });

  it.each([
    ["a guest", { ...staff, guest: true }, open, "guest"],
    [
      "a Slack Connect user",
      { ...staff, account: { ...staff.account, workspaceId: "T2" } },
      open,
      "other-workspace",
    ],
    [
      "a Teams account in a Slack install",
      { ...staff, account: { ...staff.account, platform: "teams" } },
      open,
      "other-workspace",
    ],
    ["staff in a shared channel", staff, { shared: true, paused: false }, "shared-channel"],
    ["staff in a paused channel", staff, { shared: false, paused: true }, "paused-channel"],
  ] as const)("refuses %s, with a polite reply", (_name, asker, channel, reason) => {
    const admission = admit(home, asker, channel);
    expect(admission).toMatchObject({ admit: false, reason });
    expect(admission.admit === false && admission.reply).toMatch(/^(Sorry|I'm paused)/);
  });

  it("names the asker's own problem first: a Connect user in a shared channel is from another workspace", () => {
    const connect = { ...staff, account: { ...staff.account, workspaceId: "T2" } };
    expect(admit(home, connect, { shared: true, paused: true })).toMatchObject({
      reason: "other-workspace",
    });
  });
});
