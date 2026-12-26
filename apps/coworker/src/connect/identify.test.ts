import { describe, expect, it } from "vitest";

import type { SlackUser, SlackUsers } from "../chat/slack/index.js";
import { connectingPerson } from "./identify.js";

function user(id: string, fields: Partial<SlackUser> = {}): SlackUser {
  return {
    id,
    teamId: "T1",
    stranger: false,
    deleted: false,
    isBot: false,
    isGuest: false,
    email: `${id.toLowerCase()}@example.test`,
    emailConfirmed: true,
    ...fields,
  };
}

function users(list: SlackUser[]): SlackUsers {
  const byId = new Map(list.map((entry) => [entry.id, entry]));
  return { get: async (userId) => byId.get(userId) };
}

const people = new Map([["u-ana@example.test", "p-ana"]]);
const personByEmail = async (email: string) => people.get(email);
const bot = user("U-BOT", { isBot: true, email: undefined, emailConfirmed: false });

describe("connectingPerson", () => {
  it("finds the person on the list for a member of the coworker's workspace", async () => {
    const found = await connectingPerson(
      users([bot, user("U-ANA")]),
      personByEmail,
      "U-BOT",
      "U-ANA",
    );
    expect(found).toEqual({ ok: true, personId: "p-ana" });
  });

  it("refuses a guest, without reading the person list", async () => {
    let reads = 0;
    const found = await connectingPerson(
      users([bot, user("U-ANA", { isGuest: true })]),
      async (email) => {
        reads += 1;
        return people.get(email);
      },
      "U-BOT",
      "U-ANA",
    );
    expect(found.ok).toBe(false);
    expect(reads).toBe(0);
  });

  it("refuses someone from another workspace", async () => {
    const found = await connectingPerson(
      users([bot, user("U-ANA", { teamId: "T2" })]),
      personByEmail,
      "U-BOT",
      "U-ANA",
    );
    expect(found.ok).toBe(false);
  });

  it("refuses a member who isn't on the person list", async () => {
    const found = await connectingPerson(
      users([bot, user("U-BEN")]),
      personByEmail,
      "U-BOT",
      "U-BEN",
    );
    expect(found).toMatchObject({ ok: false });
  });

  it("refuses a member whose email isn't confirmed", async () => {
    const found = await connectingPerson(
      users([bot, user("U-ANA", { emailConfirmed: false })]),
      personByEmail,
      "U-BOT",
      "U-ANA",
    );
    expect(found.ok).toBe(false);
  });

  it("refuses everyone on an org-wide Enterprise Grid install", async () => {
    const found = await connectingPerson(
      users([{ ...bot, teamId: "E1" }, user("U-ANA", { teamId: "E1" })]),
      personByEmail,
      "U-BOT",
      "U-ANA",
    );
    expect(found).toMatchObject({
      ok: false,
      reply: expect.stringContaining("answer anyone here"),
    });
  });

  it("reads the bot and the person at the same time (NIC-2464)", async () => {
    const known = users([bot, user("U-ANA")]);
    const asked: string[] = [];
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const slow: SlackUsers = {
      ...known,
      get: async (id) => {
        asked.push(id);
        await answered;
        return known.get(id);
      },
    };
    const found = connectingPerson(slow, personByEmail, "U-BOT", "U-ANA");
    await Promise.resolve();
    expect(asked).toEqual(["U-BOT", "U-ANA"]);
    answer();
    expect(await found).toMatchObject({ ok: true });
  });

  it("throws when it can't read the coworker's own workspace", async () => {
    await expect(
      connectingPerson(users([user("U-ANA")]), personByEmail, "U-BOT", "U-ANA"),
    ).rejects.toThrow("own workspace");
  });
});
