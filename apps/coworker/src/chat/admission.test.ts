import { describe, expect, it } from "vitest";
import { admit, type Asker, type ChannelState } from "./admission.js";

const home = { platform: "slack", workspaceId: "T1" } as const;
const staff: Asker = { account: { ...home, userId: "U1" }, guest: false };
const open: ChannelState = { shared: false, paused: false, enabled: true };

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
    ["staff in a shared channel", staff, { ...open, shared: true }, "shared-channel"],
    ["staff in a channel no admin turned on", staff, { ...open, enabled: false }, "channel-off"],
    ["staff in a paused channel", staff, { ...open, paused: true }, "paused-channel"],
  ] as const)("refuses %s, with a polite reply", (_name, asker, channel, reason) => {
    const admission = admit(home, asker, channel);
    expect(admission).toMatchObject({ admit: false, reason });
    expect(admission.admit === false && admission.reply).toMatch(/^(Sorry|I'm paused|I'm not)/);
  });

  it("names the asker's own problem first: a Connect user in a shared channel is from another workspace", () => {
    const connect = { ...staff, account: { ...staff.account, workspaceId: "T2" } };
    expect(admit(home, connect, { shared: true, paused: true, enabled: false })).toMatchObject({
      reason: "other-workspace",
    });
  });

  it("says a channel is off before it says it is paused, since turning it on comes first (NIC-1687)", () => {
    expect(admit(home, staff, { shared: false, paused: true, enabled: false })).toMatchObject({
      reason: "channel-off",
    });
    const off = admit(home, staff, { ...open, enabled: false });
    expect(off.admit === false && off.reply).toContain("/coworker on");
  });
});
