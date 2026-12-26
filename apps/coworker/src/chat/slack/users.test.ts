import { describe, expect, it, vi } from "vitest";

import { resolveAudience } from "../../audience/index.js";
import { resolvePrincipal } from "../../identity/index.js";
import {
  createSlackUsers,
  SlackApiError,
  slackAsker,
  slackHome,
  slackMembers,
  slackProfile,
  type SlackCall,
} from "./index.js";
import { MAX_LIST_MS, MAX_LIST_PAGES, MAX_SINGLE_READS, MAX_UNLISTED_READS } from "./users.js";

const workspace = { platform: "slack" as const, workspaceId: "T1" };

const USERS: Record<string, Record<string, unknown>> = {
  U1: { id: "U1", is_email_confirmed: true, profile: { email: " Ann@Example.com " } },
  U2: { id: "U2", is_restricted: true, is_email_confirmed: true, profile: { email: "g@x.com" } },
  U3: { id: "U3", is_ultra_restricted: true, profile: {} },
  // A person who authorised the app is still a person.
  U4: {
    id: "U4",
    is_app_user: true,
    is_email_confirmed: true,
    profile: { email: "ann@example.com" },
  },
  B1: { id: "B1", is_bot: true, is_email_confirmed: true, profile: { email: "bot@x.com" } },
  D1: { id: "D1", deleted: true, is_email_confirmed: true, profile: { email: "gone@x.com" } },
  N1: { id: "N1", is_email_confirmed: false, profile: { email: "new@x.com" } },
  // From another organisation (Slack Connect), with an email that matches a person here.
  E1: { id: "E1", team_id: "T9", is_email_confirmed: true, profile: { email: "ann@example.com" } },
  S1: {
    id: "S1",
    is_stranger: true,
    is_email_confirmed: true,
    profile: { email: "ann@example.com" },
  },
  // The coworker's bot in an Enterprise Grid org-wide install: its team is the org's.
  G1: { id: "G1", is_bot: true, team_id: "E1ORG", profile: {} },
  // Slack sent no team.
  M1: { id: "M1", team_id: null, is_email_confirmed: true, profile: { email: "ann@example.com" } },
};
for (const user of Object.values(USERS)) {
  if (!("team_id" in user)) user.team_id = "T1";
  if (user.team_id === null) delete user.team_id;
}

/** A fake Slack: users from USERS, channel members in `pages`, and a private channel unless `public`. */
function slack(pages: unknown[][] = [], options: { public?: boolean; orgShared?: boolean } = {}) {
  const log: Array<{ method: string; body: Record<string, unknown> }> = [];
  const call = (async (method: string, body: Record<string, unknown>) => {
    log.push({ method, body });
    if (method === "conversations.info") {
      return {
        ok: true,
        channel: { is_private: options.public !== true, is_org_shared: options.orgShared === true },
      };
    }
    if (method === "users.info") {
      const user = USERS[String(body.user)];
      if (user === undefined) {
        const hidden = String(body.user).startsWith("H");
        throw new SlackApiError(method, hidden ? "user_not_visible" : "user_not_found");
      }
      return { ok: true, user };
    }
    const index = body.cursor === undefined ? 0 : Number(body.cursor);
    const next = index + 1 < pages.length ? String(index + 1) : "";
    return { ok: true, members: pages[index], response_metadata: { next_cursor: next } };
  }) as SlackCall;
  return { call, log };
}

/** A Slack with a channel of `size` members, which refuses `users.info` after `infos` calls. */
function large(
  size: number,
  options: { infos?: number; list?: (page: number) => unknown; now?: () => number } = {},
) {
  const log: string[] = [];
  const user = (index: number, extra: Record<string, unknown> = {}) => ({
    id: `W${index}`,
    team_id: "T1",
    is_email_confirmed: true,
    profile: { email: `w${index}@example.com` },
    ...extra,
  });
  const ids = Array.from({ length: size }, (_, index) => `W${index}`);
  let infos = 0;
  const call = (async (method: string, body: Record<string, unknown>) => {
    log.push(method);
    if (method === "conversations.info") return { ok: true, channel: { is_private: true } };
    if (method === "conversations.members") return { ok: true, members: ids };
    if (method === "users.info") {
      infos += 1;
      if (infos > (options.infos ?? 0)) throw new SlackApiError(method, "ratelimited", 30);
      return { ok: true, user: user(Number(String(body.user).slice(1))) };
    }
    const page = body.cursor === undefined ? 0 : Number(body.cursor);
    if (options.list !== undefined) return options.list(page);
    const from = page * 200;
    const members = ids.slice(from, from + 200).map((_, index) => user(from + index));
    return {
      ok: true,
      members,
      response_metadata: { next_cursor: from + 200 < size ? String(page + 1) : "" },
    };
  }) as SlackCall;
  const users = createSlackUsers(call, {
    maxAgeMs: 60_000,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const members = slackMembers(call, users, { botUserId: "UBOT" });
  const count = (method: string) => log.filter((entry) => entry === method).length;
  return { read: () => members(workspace, "C1"), users, count, user };
}

describe("a large channel (NIC-2062)", () => {
  it("types 300 members with users.list while Slack refuses users.info, and keeps them", async () => {
    const { read, count } = large(300);
    const members = await read();
    expect(members).toHaveLength(300);
    expect(members.every((member) => member.kind === "person")).toBe(true);
    await read();
    expect(count("users.list")).toBe(2);
    expect(count("users.info")).toBe(0);
  });

  it("shares one listing between turns, and reads it again before it can expire", async () => {
    let clock = 0;
    const { read, users, count } = large(300, { infos: 1, now: () => clock });
    await users.get("W0");
    clock = 3000;
    await Promise.all([read(), read()]);
    clock = 32_000;
    await expect(read()).resolves.toHaveLength(300);
    expect(count("users.list")).toBe(2);
    expect(count("users.info")).toBe(1);
    clock = 33_000;
    await read();
    expect(count("users.list")).toBe(4);
  });

  it("reads a listed account again once its details are too old (NIC-2591)", async () => {
    let clock = 0;
    let guest = false;
    const all = Array.from({ length: 100 }, (_, i) => `W${i}`);
    const account = (id: string) => ({ ...USERS.U1, id, is_restricted: guest && id === "W1" });
    const call = (async (method: string, args: Record<string, unknown>) => {
      if (method === "conversations.info") return { ok: true, channel: { is_private: true } };
      if (method === "conversations.members") {
        return { ok: true, members: args.channel === "C1" ? all : ["W0", "W1"] };
      }
      if (method === "users.info") return { ok: true, user: account(String(args.user)) };
      return { ok: true, members: all.map(account) };
    }) as SlackCall;
    const users = createSlackUsers(call, { maxAgeMs: 60_000, now: () => clock });
    const read = slackMembers(call, users, { botUserId: "UBOT" });
    await read(workspace, "C1");
    guest = true;
    clock = 60_001;
    // Too small a channel to list everyone again.
    const members = await read(workspace, "C2");
    expect(members.map((member) => member.kind)).toEqual(["person", "guest"]);
  });

  it("lists again instead of waiting for a listing frozen since an earlier wake-up (NIC-2438)", async () => {
    let clock = 0;
    const ids = Array.from({ length: 100 }, (_, i) => `W${i}`);
    let lists = 0;
    const call = (async () => {
      lists += 1;
      if (lists === 1) return new Promise(() => undefined);
      return { ok: true, members: ids.map((id) => ({ ...USERS.U1, id })) };
    }) as SlackCall;
    const users = createSlackUsers(call, { maxAgeMs: 60_000, now: () => clock });
    void users.prefetch(ids);
    // Not while it may still end by itself.
    clock = 29_999;
    void users.prefetch(ids);
    expect(lists).toBe(1);
    clock = 30_000;
    await users.prefetch(ids);
    expect(lists).toBe(2);
  });

  it("reads a smaller channel's members one at a time", async () => {
    const { read, count } = large(MAX_SINGLE_READS, {
      infos: MAX_SINGLE_READS,
    });
    await expect(read()).resolves.toHaveLength(MAX_SINGLE_READS);
    expect(count("users.list")).toBe(0);
  });

  it("types guests, other workspaces' people, bots and deactivated accounts from the list", async () => {
    const extras = [
      { is_restricted: true },
      { team_id: "T9" },
      { is_bot: true },
      { deleted: true },
      { is_stranger: true },
    ];
    const { read, user } = large(60, {
      list: () => ({
        ok: true,
        members: Array.from({ length: 60 }, (_, index) =>
          index === 3 ? { id: "W3", deleted: true } : user(index, extras[index]),
        ),
      }),
    });
    const kinds = (await read()).slice(0, 5).map((member) => [member.account.userId, member.kind]);
    expect(kinds).toEqual([
      ["W0", "guest"],
      ["W1", "guest"],
      ["W2", "bot"],
      ["W4", "guest"],
      ["W5", "person"],
    ]);
  });

  it("never reads who asked from the list, which may not say their email is confirmed", async () => {
    const { read, users, count, user } = large(60, {
      infos: 1,
      list: () => ({
        ok: true,
        members: Array.from({ length: 60 }, (_, index) =>
          user(index, { is_email_confirmed: undefined }),
        ),
      }),
    });
    await expect(read()).resolves.toHaveLength(60);
    await expect(users.members.get("W1")).resolves.toMatchObject({ emailConfirmed: false });
    expect(count("users.info")).toBe(0);
    await expect(users.get("W1")).resolves.toMatchObject({ emailConfirmed: true });
  });

  it("keeps what a listing read when it is cut short, and lists again only once Slack allows (NIC-2086)", async () => {
    let clock = 0;
    let calls = 0;
    const slackOf = large(60, {
      now: () => clock,
      list: () => {
        calls += 1;
        if (calls > 1) throw new SlackApiError("users.list", "ratelimited", 30);
        return {
          ok: true,
          members: Array.from({ length: 60 }, (_, index) => slackOf.user(index)),
          response_metadata: { next_cursor: "1" },
        };
      },
    });
    await slackOf.read();
    await expect(slackOf.read()).resolves.toHaveLength(60);
    expect(calls).toBe(2);
    clock = 29_999;
    await slackOf.read();
    expect(calls).toBe(2);
    clock = 30_000;
    await expect(slackOf.read()).resolves.toHaveLength(60);
    expect(calls).toBe(3);
    expect(slackOf.count("users.info")).toBe(0);
  });

  it("doesn't repeat a listing that left out too many (NIC-2086)", async () => {
    let clock = 0;
    const slackOf = large(100, {
      now: () => clock,
      list: () => ({ ok: true, members: [slackOf.user(0)] }),
    });
    for (clock of [0, 29_999]) {
      await expect(slackOf.read()).rejects.toMatchObject({ name: "UnlistedMembersError" });
      expect(slackOf.count("users.list")).toBe(1);
    }
    clock = 30_000;
    await expect(slackOf.read()).rejects.toThrow("aren't in Slack's account list");
    expect(slackOf.count("users.list")).toBe(2);
  });

  it("lists again at once after a request that timed out (NIC-2086)", async () => {
    let calls = 0;
    const slackOf = large(100, {
      list: () => {
        calls += 1;
        if (calls === 1) throw new SlackApiError("users.list", "timeout");
        return { ok: true, members: Array.from({ length: 100 }, (_, i) => slackOf.user(i)) };
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(slackOf.read()).rejects.toThrow("aren't in Slack's account list");
    const line = ["coworker: couldn't list all the workspace's accounts", { code: "timeout" }];
    expect(warn.mock.calls).toEqual([line]);
    await expect(slackOf.read()).resolves.toHaveLength(100);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("stops a slow listing, keeping what it read (NIC-2086)", async () => {
    let clock = 0;
    const slackOf = large(60, {
      now: () => clock,
      list: (page) => {
        clock += 6000;
        return {
          ok: true,
          members: page === 0 ? Array.from({ length: 60 }, (_, index) => slackOf.user(index)) : [],
          response_metadata: { next_cursor: `${page + 1}` },
        };
      },
    });
    await expect(slackOf.read()).resolves.toHaveLength(60);
    const pages = Math.ceil(MAX_LIST_MS / 6000);
    expect(slackOf.count("users.list")).toBe(pages);
    // Everyone in the channel is known, so nothing is listed again.
    await slackOf.read();
    expect(slackOf.count("users.list")).toBe(pages);
    expect(slackOf.count("users.info")).toBe(0);
  });

  it("asks users.info for those the list leaves out, and fails when Slack refuses", async () => {
    const partial = (infos: number) => {
      const slackOf = large(60, {
        infos,
        list: () => ({
          ok: true,
          members: Array.from({ length: 58 }, (_, index) => slackOf.user(index)),
        }),
      });
      return slackOf;
    };
    const answered = partial(2);
    await expect(answered.read()).resolves.toHaveLength(60);
    expect(answered.count("users.info")).toBe(2);
    await expect(partial(1).read()).rejects.toMatchObject({ code: "ratelimited" });
  });

  it("falls back to users.info when the list fails or never ends", async () => {
    const failing = large(60, {
      infos: 60,
      list: () => {
        throw new SlackApiError("users.list", "ratelimited", 30);
      },
    });
    await expect(failing.read()).resolves.toHaveLength(60);
    const endless = large(60, {
      infos: 60,
      list: (page) => ({
        ok: true,
        members: [],
        response_metadata: { next_cursor: `${page + 1}` },
      }),
    });
    await expect(endless.read()).resolves.toHaveLength(60);
    expect(endless.count("users.list")).toBe(MAX_LIST_PAGES);
  });

  it("reads no one alone when the list leaves out too many (NIC-2085)", async () => {
    const without = (missing: number) => {
      const slackOf = large(100, {
        infos: 100,
        list: () => ({
          ok: true,
          members: Array.from({ length: 100 - missing }, (_, index) => slackOf.user(index)),
        }),
      });
      return slackOf;
    };
    await expect(without(MAX_UNLISTED_READS).read()).resolves.toHaveLength(100);
    const tooMany = without(MAX_UNLISTED_READS + 1);
    await expect(tooMany.read()).rejects.toThrow("aren't in Slack's account list");
    expect(tooMany.count("users.info")).toBe(0);
    // Who asked can still be read.
    await expect(tooMany.users.get("W99")).resolves.toMatchObject({ id: "W99" });
  });

  it("counts on what a listing just read, though it was cut short (NIC-2086)", async () => {
    let clock = 0;
    let more = false;
    const slackOf = large(100, {
      infos: 100,
      now: () => clock,
      list: (page) => {
        if (page > 0) throw new SlackApiError("users.list", "ratelimited", 30);
        return {
          ok: true,
          members: Array.from({ length: 100 }, (_, index) => slackOf.user(index)),
          response_metadata: { next_cursor: more ? "1" : "" },
        };
      },
    });
    await slackOf.read();
    more = true;
    clock = 35_000;
    await expect(slackOf.read()).resolves.toHaveLength(100);
    expect(slackOf.count("users.info")).toBe(0);
  });

  it("doesn't count on a list that may expire during the read (NIC-2086)", async () => {
    let clock = 0;
    let refused = false;
    const slackOf = large(100, {
      infos: 100,
      now: () => clock,
      list: () => {
        if (refused) throw new SlackApiError("users.list", "ratelimited", 30);
        return { ok: true, members: Array.from({ length: 100 }, (_, i) => slackOf.user(i)) };
      },
    });
    await slackOf.read();
    refused = true;
    clock = 29_000;
    await expect(slackOf.read()).resolves.toHaveLength(100);
    clock = 58_000;
    await expect(slackOf.read()).rejects.toThrow("aren't in Slack's account list");
    expect(slackOf.count("users.info")).toBe(0);
  });
});

describe("createSlackUsers", () => {
  it("reuses a user for maxAgeMs, then reads it again", async () => {
    let clock = 0;
    const { call, log } = slack();
    const users = createSlackUsers(call, { maxAgeMs: 1000, now: () => clock });

    await Promise.all([users.get("U1"), users.get("U1")]);
    clock = 999;
    await users.get("U1");
    expect(log).toHaveLength(1);
    clock = 1000;
    await users.get("U1");
    expect(log).toHaveLength(2);
  });

  it("asks again instead of waiting for a lookup that began 5 seconds ago (NIC-2438)", async () => {
    let clock = 0;
    let calls = 0;
    const call = (async () => {
      calls += 1;
      // The first request never answers, as one frozen with its container.
      if (calls === 1) return new Promise(() => undefined);
      return { ok: true, user: USERS.U1 };
    }) as SlackCall;
    const users = createSlackUsers(call, { maxAgeMs: 60_000, now: () => clock });
    void users.get("U1");
    clock = 4999;
    void users.get("U1");
    expect(calls).toBe(1);
    clock = 5000;
    await expect(users.get("U1")).resolves.toMatchObject({ id: "U1" });
    await users.get("U1");
    expect(calls).toBe(2);
  });

  it("answers undefined for a user Slack doesn't know, and doesn't keep a failed lookup", async () => {
    let fail = true;
    const call = (async () => {
      if (fail) throw new SlackApiError("users.info", "ratelimited", 1);
      return { ok: true, user: USERS.U1 };
    }) as SlackCall;
    const users = createSlackUsers(call, { maxAgeMs: 60_000 });

    await expect(users.get("U1")).rejects.toMatchObject({ code: "ratelimited" });
    fail = false;
    await expect(users.get("U1")).resolves.toMatchObject({ id: "U1" });
    await expect(
      createSlackUsers(slack().call, { maxAgeMs: 1 }).get("U9"),
    ).resolves.toBeUndefined();
  });

  it("refuses an answer for another user", async () => {
    const call = (async () => ({ ok: true, user: USERS.U2 })) as SlackCall;

    await expect(createSlackUsers(call, { maxAgeMs: 1 }).get("U1")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});

describe("slackProfile", () => {
  function identity() {
    const users = createSlackUsers(slack().call, { maxAgeMs: 60_000 });
    return {
      profile: slackProfile(users),
      personByEmail: async (email: string) => (email === "ann@example.com" ? "p-ann" : undefined),
    };
  }

  it("maps a person with a confirmed email", async () => {
    await expect(resolvePrincipal(identity(), { ...workspace, userId: "U1" })).resolves.toEqual({
      ok: true,
      principal: { personId: "p-ann", chat: { ...workspace, userId: "U1" } },
    });
  });

  it.each([
    ["U9", "unknown-account"],
    ["D1", "deactivated"],
    ["N1", "no-confirmed-email"],
    ["B1", "no-confirmed-email"],
    ["U3", "no-confirmed-email"],
    ["U2", "unmapped"],
    ["E1", "unknown-account"],
    ["S1", "unknown-account"],
    ["M1", "unknown-account"],
  ])("refuses %s as %s", async (userId, reason) => {
    await expect(resolvePrincipal(identity(), { ...workspace, userId })).resolves.toMatchObject({
      ok: false,
      reason,
    });
  });

  it("maps a person who authorised the app", async () => {
    await expect(
      resolvePrincipal(identity(), { ...workspace, userId: "U4" }),
    ).resolves.toMatchObject({
      ok: true,
    });
  });

  it("knows no Teams account", async () => {
    await expect(
      identity().profile({ platform: "teams", workspaceId: "T1", userId: "U1" }),
    ).resolves.toBeUndefined();
  });
});

describe("slackMembers", () => {
  it("types each member across pages, leaving out deactivated accounts", async () => {
    const { call, log } = slack([
      ["UBOT", "U1", "U2"],
      ["U3", "B1", "D1", "X9", "U1"],
    ]);
    const members = slackMembers(call, createSlackUsers(call, { maxAgeMs: 60_000 }), {
      botUserId: "UBOT",
    });

    await expect(members(workspace, "C1")).resolves.toEqual([
      { account: { ...workspace, userId: "UBOT" }, kind: "self" },
      { account: { ...workspace, userId: "U1" }, kind: "person" },
      { account: { ...workspace, userId: "U2" }, kind: "guest" },
      { account: { ...workspace, userId: "U3" }, kind: "guest" },
      { account: { ...workspace, userId: "B1" }, kind: "bot" },
      { account: { ...workspace, userId: "X9" }, kind: "guest" },
    ]);
    const pagesAsked = log.filter((entry) => entry.method === "conversations.members");
    expect(pagesAsked.map((entry) => entry.body)).toEqual([
      { channel: "C1", limit: 1000 },
      { channel: "C1", limit: 1000, cursor: "1" },
    ]);
  });

  it("counts a member from another organisation as an unmapped guest", async () => {
    const { call } = slack([["UBOT", "U1", "E1", "S1", "U4", "H1"]]);
    const users = createSlackUsers(call, { maxAgeMs: 60_000 });
    const identity = {
      profile: slackProfile(users),
      personByEmail: async (email: string) => (email === "ann@example.com" ? "p-ann" : undefined),
    };
    const source = {
      members: slackMembers(call, users, { botUserId: "UBOT" }),
      personFor: async (account: Parameters<typeof identity.profile>[0]) => {
        const result = await resolvePrincipal(identity, account);
        return result.ok ? result.principal.personId : undefined;
      },
      readable: async (_personId: string, resources: readonly string[]) => resources,
    };

    const audience = await resolveAudience(source, workspace, "C1", ["org:1"]);
    expect(
      audience.map((member) => [member.personId, member.guest, member.readableResources]),
    ).toEqual([
      ["p-ann", false, ["org:1"]],
      ["unmapped:slack:T1:E1", true, []],
      ["unmapped:slack:T1:S1", true, []],
      ["p-ann", false, ["org:1"]],
      ["unmapped:slack:T1:H1", true, []],
    ]);
  });

  it("adds anyone in the workspace for a public channel, read when it is asked (NIC-1710)", async () => {
    const { call, log } = slack([["UBOT", "U1"]], { public: true });
    const members = slackMembers(call, createSlackUsers(call, { maxAgeMs: 60_000 }), {
      botUserId: "UBOT",
    });

    await expect(members(workspace, "C1")).resolves.toEqual([
      { account: { ...workspace, userId: "" }, kind: "anyone" },
      { account: { ...workspace, userId: "UBOT" }, kind: "self" },
      { account: { ...workspace, userId: "U1" }, kind: "person" },
    ]);
    expect(log.find((entry) => entry.method === "conversations.info")?.body).toEqual({
      channel: "C1",
    });
  });

  it("adds anyone of the org's other workspaces for a public channel shared across the org (NIC-1711)", async () => {
    const read = (options: { public?: boolean; orgShared?: boolean }) => {
      const { call } = slack([["U1"]], options);
      return slackMembers(call, createSlackUsers(call, { maxAgeMs: 60_000 }), {
        botUserId: "UBOT",
      })(workspace, "C1");
    };

    await expect(read({ public: true, orgShared: true })).resolves.toEqual([
      { account: { ...workspace, userId: "" }, kind: "anyone" },
      { account: { ...workspace, workspaceId: "", userId: "" }, kind: "anyone" },
      { account: { ...workspace, userId: "U1" }, kind: "person" },
    ]);
    // A private channel shared across the org lists its members, who are all there is.
    await expect(read({ orgShared: true })).resolves.toEqual([
      { account: { ...workspace, userId: "U1" }, kind: "person" },
    ]);
  });

  it("throws when the channel can't be read, so nothing is posted to the thread", async () => {
    const call = (async (method: string) => {
      if (method === "conversations.info") throw new SlackApiError(method, "timeout");
      return { ok: true, members: ["U1"] };
    }) as SlackCall;
    const members = slackMembers(call, createSlackUsers(call, { maxAgeMs: 1 }), {
      botUserId: "UBOT",
    });

    await expect(members(workspace, "C1")).rejects.toMatchObject({ code: "timeout" });
  });

  it("throws when a lookup fails, so nothing is posted to the thread", async () => {
    const call = (async (method: string) => {
      if (method === "conversations.info") return { ok: true, channel: { is_private: true } };
      if (method === "users.info") throw new SlackApiError(method, "timeout");
      return { ok: true, members: ["U1"] };
    }) as SlackCall;
    const members = slackMembers(call, createSlackUsers(call, { maxAgeMs: 1 }), {
      botUserId: "UBOT",
    });

    await expect(members(workspace, "C1")).rejects.toMatchObject({ code: "timeout" });
  });

  it("feeds the audience check, reading each user once", async () => {
    const { call, log } = slack([["UBOT", "U1", "U2", "B1"]]);
    const users = createSlackUsers(call, { maxAgeMs: 60_000 });
    const identity = {
      profile: slackProfile(users),
      personByEmail: async (email: string) =>
        ({ "ann@example.com": "p-ann", "g@x.com": "p-guest" })[email],
    };
    const source = {
      members: slackMembers(call, users, { botUserId: "UBOT" }),
      personFor: async (account: Parameters<typeof identity.profile>[0]) => {
        const result = await resolvePrincipal(identity, account);
        return result.ok ? result.principal.personId : undefined;
      },
      readable: async (_personId: string, resources: readonly string[]) => resources,
    };

    const audience = await resolveAudience(source, workspace, "C1", ["org:1"]);
    expect(
      audience.map((member) => [member.personId, member.guest, member.readableResources]),
    ).toEqual([
      ["p-ann", false, ["org:1"]],
      ["p-guest", true, ["org:1"]],
      ["unmapped:slack:T1:B1", true, []],
    ]);
    expect(log.filter((entry) => entry.method === "users.info")).toHaveLength(3);
  });
});

describe("slackAsker (NIC-1477)", () => {
  it("gives admission the user's own workspace and whether they are a guest", async () => {
    const users = createSlackUsers(slack().call, { maxAgeMs: 1000 });
    const asker = (id: string) => slackAsker(users, id);
    expect(await asker("U1")).toEqual({
      account: { platform: "slack", workspaceId: "T1", userId: "U1" },
      guest: false,
    });
    expect(await asker("U2")).toMatchObject({ guest: true });
    expect(await asker("U3")).toMatchObject({ guest: true });
    expect(await asker("E1")).toMatchObject({ account: { workspaceId: "T9" } });
    // A stranger, a user with no team, and one Slack doesn't know or won't show (NIC-2426) have no
    // workspace.
    for (const id of ["S1", "M1", "X9", "H1"]) {
      expect(await asker(id), id).toEqual({
        account: { platform: "slack", workspaceId: "", userId: id },
        guest: false,
      });
    }
  });

  it("throws when Slack can't be read", async () => {
    const failing = (async () => {
      throw new SlackApiError("users.info", "ratelimited");
    }) as SlackCall;
    const users = createSlackUsers(failing, { maxAgeMs: 1000 });
    await expect(slackAsker(users, "U1")).rejects.toThrow("ratelimited");
  });
});

describe("slackHome (NIC-1477)", () => {
  it("is the workspace of the coworker's own bot user", async () => {
    const users = createSlackUsers(slack().call, { maxAgeMs: 1000 });
    expect(await slackHome(users, "B1")).toEqual({ platform: "slack", workspaceId: "T1" });
  });

  it("throws when the bot user is unknown or has no workspace", async () => {
    const users = createSlackUsers(slack().call, { maxAgeMs: 1000 });
    await expect(slackHome(users, "X9")).rejects.toThrow("own workspace");
    await expect(slackHome(users, "M1")).rejects.toThrow("own workspace");
  });

  it("refuses an Enterprise Grid org-wide install loudly (NIC-1674)", async () => {
    const users = createSlackUsers(slack().call, { maxAgeMs: 1000 });
    await expect(slackHome(users, "G1")).rejects.toThrow("org-wide in an Enterprise Grid");
  });
});
