import { describe, expect, it, vi } from "vitest";

import {
  PEOPLE_EMPTY_TEXT,
  PEOPLE_LIST_MAX,
  PEOPLE_USAGE_TEXT,
  peopleCommand,
  type PeopleCommandDeps,
} from "./people.js";
import type { SlackUser } from "./users.js";
import { SlackApiError } from "./web.js";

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

function setup(users: SlackUser[], bot: Partial<SlackUser> = {}) {
  const known = new Map(
    [user("UBOT", { isBot: true, email: undefined, emailConfirmed: false, ...bot }), ...users].map(
      (entry) => [entry.id, entry],
    ),
  );
  const emails: string[] = [];
  const deps: PeopleCommandDeps = {
    users: {
      get: async (id) => {
        if (id === "UHIDDEN") throw new SlackApiError("users.info", "user_not_visible");
        return known.get(id);
      },
    },
    botUserId: "UBOT",
    admins: new Set(["UADMIN", "UBOSS"]),
    store: {
      personByEmail: async (email) => (emails.includes(email) ? `id:${email}` : undefined),
      add: async ({ email }) => {
        emails.push(email);
        return { id: `id:${email}`, email, name: undefined };
      },
      remove: async (id) => {
        const at = emails.indexOf(id.slice(3));
        if (at >= 0) emails.splice(at, 1);
        return at >= 0;
      },
      list: async () => emails.map((email) => ({ id: `id:${email}`, email, name: undefined })),
    },
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const run = (text: string) => peopleCommand(deps, text.split(" "), "UADMIN");
  return { run, emails, warn };
}

describe("peopleCommand (NIC-2056)", () => {
  it("adds a person by the confirmed email Slack shows, lists them and removes them", async () => {
    const { run, emails, warn } = setup([user("UANA")]);
    expect(await run("list")).toBe(PEOPLE_EMPTY_TEXT);
    expect(await run("add <@UANA|ana>")).toContain("Added <@UANA>");
    expect(emails).toEqual(["uana@example.test"]);
    expect(await run("add UANA")).toContain("already on the people list");
    expect(await run("list")).toBe("On the people list: 1.\n• uana@example.test");
    const removed = await run("remove <@UANA>");
    expect(removed).toContain("Removed <@UANA>");
    expect(removed).toContain(
      "Unless the email Slack shows for them then is on the list, each routine they added stops for good",
    ); // NIC-2434
    expect(emails).toEqual([]);
    expect(await run("remove UANA")).toContain("nothing changed");
    // Each change is logged by Slack id, for a restore, and never with the email.
    expect(warn.mock.calls.map((call) => call[1])).toEqual([
      { by: "UADMIN", subject: "UANA" },
      { by: "UADMIN", subject: "UANA" },
    ]);
  });

  it("says that a removed admin is still an admin (NIC-2437)", async () => {
    const { run, warn } = setup([user("UANA"), user("UBOSS")]);
    await run("add UANA");
    await run("add UBOSS");
    expect(await run("remove UANA")).not.toContain("coworker.admins");
    expect(await run("remove UBOSS")).toContain("They are still one of my admins:");
    // Not on the list, so nothing is removed, but they are an admin all the same (NIC-2442).
    expect(await run("remove UBOSS")).toMatch(/nothing changed.*They are still one of my admins:/s);
    // By email, whose Slack account it is isn't known.
    await run("add UBOSS");
    expect(await run("remove uboss@example.test")).toContain("If they are in `coworker.admins`,");
    // Logged for a restore, without the email (NIC-2553).
    expect(warn.mock.lastCall).toEqual([
      "coworker: an admin removed a person from the people list",
      { by: "UADMIN", subject: "an email" },
    ]);
  });

  it("adds nobody the coworker would still refuse", async () => {
    const { run, emails } = setup([
      user("UGUEST", { isGuest: true }),
      user("UGONE", { deleted: true }),
      user("UAWAY", { teamId: "T2" }),
      user("UNEW", { emailConfirmed: false }),
      user("UAPP", { isBot: true }),
    ]);
    expect(await run("add UGUEST")).toContain("guest");
    expect(await run("add UGONE")).toContain("deactivated");
    expect(await run("add UAWAY")).toContain("aren't a member");
    expect(await run("add UNKNOWN")).toContain("aren't a member");
    // Slack won't show the app this user (`user_not_visible`).
    expect(await run("add UHIDDEN")).toContain("aren't a member");
    expect(await run("add UNEW")).toContain("no confirmed email");
    expect(await run("add UAPP")).toContain("no confirmed email");
    expect(emails).toEqual([]);
  });

  it("removes an entry by its email when Slack no longer shows it, plain or as a link", async () => {
    const { run, emails, warn } = setup([user("UOLD", { email: undefined })]);
    emails.push("old@example.test", "older@example.test", "r&d@example.test");
    expect(await run("remove UOLD")).toContain("/coworker people remove <email>");
    expect(await run("remove UHIDDEN")).toContain("/coworker people remove <email>");
    expect(await run("remove old@example.test")).toContain("Removed old@example.test");
    expect(await run("remove <mailto:older@example.test|older@example.test>")).toContain("Removed");
    // Slack sends `&` escaped, and the reply escapes it again.
    expect(await run("remove r&amp;d@example.test")).toContain("Removed r&amp;d@example.test");
    expect(emails).toEqual([]);
    expect(await run("remove old@example.test")).toContain("nothing changed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("@example.test");
  });

  it("never removes someone by the email of an account from another workspace (NIC-2357)", async () => {
    const outside = [
      user("UAWAY", { teamId: "T2", email: "ana@example.test" }),
      user("USTRANGER", { stranger: true, email: "ana@example.test" }),
    ];
    const { run, emails } = setup(outside);
    emails.push("ana@example.test");
    for (const id of ["UAWAY", "USTRANGER"]) {
      expect(await run(`remove ${id}`)).toContain("/coworker people remove <email>");
    }
    // An org-wide install, or a bot user with no workspace: it can't tell whose account it is.
    for (const teamId of ["E1", undefined]) {
      const unsure = setup([user("UANA", { email: "ana@example.test" })], { teamId });
      unsure.emails.push("ana@example.test");
      expect(await unsure.run("remove UANA")).toContain("/coworker people remove <email>");
      expect(unsure.emails).toEqual(["ana@example.test"]);
    }
    expect(emails).toEqual(["ana@example.test"]);
  });

  it("explains itself for anything else, and never adds by email", async () => {
    const { run, emails } = setup([user("UANA")]);
    for (const text of [
      "",
      "add",
      "add @ana",
      "add ana@example.test",
      "add UANA UBEN",
      "list all people",
    ]) {
      expect(await run(text)).toBe(PEOPLE_USAGE_TEXT);
    }
    expect(emails).toEqual([]);
  });

  it("says an org-wide install isn't supported, and cuts a long list", async () => {
    const grid = setup([user("UANA")], { teamId: "E1" });
    expect(await grid.run("add UANA")).toContain("Enterprise Grid");
    const { run, emails } = setup([]);
    for (let i = 0; i < PEOPLE_LIST_MAX + 5; i += 1) emails.push(`p${String(i)}@example.test`);
    const text = await run("list");
    expect(text).toContain(`On the people list: ${String(PEOPLE_LIST_MAX + 5)}.`);
    expect(text).toContain("…and 5 more. To find someone, give part of their email");
    expect(text).not.toContain("p104@");
  });

  it("says whether a mentioned person is on the list (NIC-2641)", async () => {
    const { run } = setup([user("UANA"), user("UGUS", { emailConfirmed: false })]);
    expect(await run("list <@UANA|ana>")).toContain("<@UANA> isn't on the people list");
    expect(await run("add <@UANA|ana>")).toContain("until an admin runs `/coworker resume`");
    expect(await run("list <@UANA|ana>")).toBe(
      "<@UANA> is on the people list, as uana@example.test.",
    );
    expect(await run("list <@UGUS>")).toContain("Give part of their email instead");
  });

  it("lists only the emails that contain the text, however Slack sends it (NIC-2264)", async () => {
    const { run, emails } = setup([]);
    for (let i = 0; i < PEOPLE_LIST_MAX; i += 1) emails.push(`p${String(i)}@example.test`);
    emails.push("zoe@acme.test", "r&d@acme.test");
    const zoe = "On the people list with zoe in their email: 1.\n• zoe@acme.test";
    expect(await run("list Zoe")).toBe(zoe);
    // Capitals can look like a user id.
    emails.push("wilson@acme.org");
    expect(await run("list WILSON")).toContain("• wilson@acme.org");
    expect(await run("list <mailto:zoe@acme.test|zoe@acme.test>")).toContain("• zoe@acme.test");
    expect(await run("list @<http://acme.test|acme.test>")).toContain(
      "On the people list with @acme.test in their email: 2.",
    );
    expect(await run("list r&amp;d")).toContain("• r&amp;d@acme.test");
    expect(await run("list nobody")).toBe("On the people list with nobody in their email: 0.");
    expect(await run("list zoe acme")).toBe(PEOPLE_USAGE_TEXT);
  });
});
