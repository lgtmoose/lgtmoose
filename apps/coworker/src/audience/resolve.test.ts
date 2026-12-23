import { describe, expect, it } from "vitest";
import type { ChatAccount, Label, Principal, Sink, WorkspaceRef } from "../contracts/index.js";
import { createDecide } from "../policy/index.js";
import {
  LOOKUPS_AT_ONCE,
  resolveAudience,
  type AudienceSource,
  type ChannelMember,
} from "./resolve.js";

const slack = { platform: "slack", workspaceId: "T1" } as const;
const connect = { platform: "slack", workspaceId: "T2" } as const;
const org1 = "partake:org-1";

function account(userId: string, workspace: WorkspaceRef = slack): ChatAccount {
  return { ...workspace, userId };
}

const ana: ChannelMember = { account: account("U-ana"), kind: "person" };
const ben: ChannelMember = { account: account("U-ben"), kind: "person" };
const gus: ChannelMember = { account: account("U-gus"), kind: "guest" };
const con: ChannelMember = { account: account("U-con", connect), kind: "person" };
const app: ChannelMember = { account: account("B-gh"), kind: "bot" };
const self: ChannelMember = { account: account("B-coworker"), kind: "self" };
const newcomer: ChannelMember = { account: account("U-new"), kind: "person" };
const anyone: ChannelMember = { account: account(""), kind: "anyone" };
const anyoneInTheOrg: ChannelMember = {
  account: account("", { platform: "slack", workspaceId: "" }),
  kind: "anyone",
};

/** People, by Slack user: who they are and which resources they may read. */
const people: Record<string, { personId: string; readable: string[] }> = {
  "U-ana": { personId: "p-ana", readable: [org1] },
  "U-ben": { personId: "p-ben", readable: [] },
  "U-gus": { personId: "p-gus", readable: [org1] },
  "U-con": { personId: "p-con", readable: [org1] },
  "U-new": { personId: "p-new", readable: [] },
};

function source(channels: Record<string, ChannelMember[]>): AudienceSource {
  return {
    members: async (_workspace, channelId) => channels[channelId] ?? [],
    personFor: async (chat) => people[chat.userId]?.personId,
    readable: async (personId, resources) => {
      const person = Object.values(people).find((p) => p.personId === personId);
      // A source may answer with more than was asked; only asked resources count.
      return [...(person?.readable.filter((r) => resources.includes(r)) ?? []), "partake:org-9"];
    },
  };
}

const decide = createDecide({ linkHosts: [] });
const asker: Principal = { personId: "p-ana", chat: account("U-ana") };
const staffData: Label = {
  source: "linear",
  readers: { kind: "workspace", workspace: slack },
  trusted: true,
};
const org1Data: Label = {
  source: "partake",
  readers: { kind: "source-access", resource: org1 },
  trusted: true,
};

async function replyIn(audienceSource: AudienceSource, channelId: string, label: Label) {
  const audience = await resolveAudience(audienceSource, slack, channelId, [org1]);
  const sink: Sink = { kind: "thread-reply", channelId, threadId: "1.0", audience };
  return decide(sink, label, asker).outcome;
}

describe("resolveAudience with decide", () => {
  const channels = {
    "C-public-guest": [self, ana, ben, gus],
    "C-staff": [self, ana, ben],
    "C-private": [self, ana, ben],
    "C-org1": [self, ana],
    "D-ana": [self, ana],
    "C-connect": [self, ana, con],
    "C-app": [self, ana, app],
    // A public channel whose only member is the asker: anyone in the workspace can read it.
    "C-public-alone": [anyone, self, ana],
    // The same, shared across an Enterprise Grid org: its other workspaces can read it too.
    "C-org-shared": [anyone, anyoneInTheOrg, self, ana],
  };
  const s = source(channels);

  it("keeps staff data out of a public channel with a guest", async () => {
    expect(await replyIn(s, "C-public-guest", staffData)).toBe("refuse");
  });

  it("keeps the asker's data out of a public channel they are alone in, but lets staff data in (NIC-1710)", async () => {
    const askerOnly: Label = {
      source: "linear",
      readers: { kind: "people", personIds: ["p-ana"] },
      trusted: false,
    };
    expect(await replyIn(s, "C-public-alone", askerOnly)).toBe("refuse");
    expect(await replyIn(s, "C-public-alone", org1Data)).toBe("refuse");
    expect(await replyIn(s, "C-public-alone", staffData)).toBe("run");
    // Ana alone in a private channel may get her own data there.
    expect(await replyIn(s, "C-org1", askerOnly)).toBe("run");
  });

  it("keeps even staff data out of a public channel shared across the org (NIC-1711)", async () => {
    expect(await replyIn(s, "C-org-shared", staffData)).toBe("refuse");
    expect(await replyIn(s, "C-org-shared", org1Data)).toBe("refuse");
  });

  it("lets staff data into a member-only channel", async () => {
    expect(await replyIn(s, "C-staff", staffData)).toBe("run");
  });

  it("keeps a merchant's data out of a private channel where one member lacks access", async () => {
    expect(await replyIn(s, "C-private", org1Data)).toBe("refuse");
    expect(await replyIn(s, "C-org1", org1Data)).toBe("run");
  });

  it("answers in a DM with the asker, leaving the coworker out", async () => {
    expect(await replyIn(s, "D-ana", org1Data)).toBe("run");
    expect(await replyIn(s, "D-ana", staffData)).toBe("run");
  });

  it("keeps staff data from a Slack Connect user and another app", async () => {
    expect(await replyIn(s, "C-connect", staffData)).toBe("refuse");
    expect(await replyIn(s, "C-app", staffData)).toBe("refuse");
  });

  it("reads membership when it is called, so someone who joined mid-turn counts", async () => {
    const live = { "C-org1": [self, ana] };
    const liveSource = source(live);
    expect(await replyIn(liveSource, "C-org1", org1Data)).toBe("run");
    live["C-org1"] = [self, ana, newcomer];
    expect(await replyIn(liveSource, "C-org1", org1Data)).toBe("refuse");
  });
});

describe("resolveAudience", () => {
  it("gives an unmapped person an id that matches no one, and no resources", async () => {
    const stranger: ChannelMember = { account: account("U-unknown"), kind: "person" };
    const audience = await resolveAudience(source({ C: [stranger] }), slack, "C", [org1]);
    expect(audience).toEqual([
      {
        personId: "unmapped:slack:T1:U-unknown",
        workspace: slack,
        guest: false,
        readableResources: [],
      },
    ]);
  });

  it("keeps only the resources asked about, whatever the source returns", async () => {
    const audience = await resolveAudience(source({ C: [ana] }), slack, "C", [org1]);
    expect(audience[0]?.readableResources).toEqual([org1]);
  });

  it("looks up 3,000 members a few at a time, in order (NIC-2083)", async () => {
    let running = 0;
    let most = 0;
    const many = Array.from({ length: 3000 }, (_, index): ChannelMember => ({
      account: account(`U-${index}`),
      kind: "person",
    }));
    const audience = await resolveAudience(
      {
        ...source({ "C-many": many }),
        personFor: async (chat) => {
          running += 1;
          most = Math.max(most, running);
          await Promise.resolve();
          running -= 1;
          return `p-${chat.userId}`;
        },
      },
      slack,
      "C-many",
      [],
    );
    expect(audience.map((member) => member.personId)).toEqual(
      many.map((member) => `p-${member.account.userId}`),
    );
    expect(most).toBe(LOOKUPS_AT_ONCE);
  });

  it("never looks up a person for an app", async () => {
    const lookups: string[] = [];
    const s = {
      ...source({ C: [app] }),
      personFor: async (chat: ChatAccount) => {
        lookups.push(chat.userId);
        return "p-x";
      },
    };
    const audience = await resolveAudience(s, slack, "C", [org1]);
    expect(lookups).toEqual([]);
    expect(audience[0]).toMatchObject({ guest: true, readableResources: [] });
  });

  it("counts anyone in a public channel as staff with no person and no resources (NIC-1710)", async () => {
    const lookups: string[] = [];
    const s = {
      ...source({ C: [anyone] }),
      personFor: async (chat: ChatAccount) => {
        lookups.push(chat.userId);
        return "p-x";
      },
    };
    const audience = await resolveAudience(s, slack, "C", [org1]);
    expect(lookups).toEqual([]);
    expect(audience).toEqual([
      { personId: "anyone:slack:T1", workspace: slack, guest: false, readableResources: [] },
    ]);
  });
});
