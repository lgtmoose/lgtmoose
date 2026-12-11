import { describe, expect, it } from "vitest";

import type { ChatAccount } from "../contracts/index.js";
import { personFor, resolvePrincipal, type ChatProfile, type IdentitySource } from "./index.js";

const ana: ChatAccount = { platform: "slack", workspaceId: "T1", userId: "U-ana" };

function source(profile: ChatProfile | undefined, people: Record<string, string> = {}) {
  const asked: string[] = [];
  const identity: IdentitySource = {
    profile: async () => profile,
    personByEmail: async (email) => {
      asked.push(email);
      return people[email];
    },
  };
  return { identity, asked };
}

const confirmed = (email: string | undefined): ChatProfile => ({
  email,
  emailConfirmed: true,
  deactivated: false,
});

describe("resolvePrincipal", () => {
  it("maps an account to the person with its confirmed email", async () => {
    const { identity } = source(confirmed("ana@partake.test"), { "ana@partake.test": "p-ana" });
    expect(await resolvePrincipal(identity, ana)).toEqual({
      ok: true,
      principal: { personId: "p-ana", chat: ana },
    });
  });

  it("compares emails trimmed and in lower case", async () => {
    const { identity, asked } = source(confirmed("  Ana@Partake.TEST "), {
      "ana@partake.test": "p-ana",
    });
    expect((await resolvePrincipal(identity, ana)).ok).toBe(true);
    expect(asked).toEqual(["ana@partake.test"]);
  });

  it.each([
    ["an account the platform doesn't know", undefined, "unknown-account"],
    [
      "a deactivated account",
      { email: "ana@partake.test", emailConfirmed: true, deactivated: true },
      "deactivated",
    ],
    [
      "an unconfirmed email",
      { email: "ana@partake.test", emailConfirmed: false, deactivated: false },
      "no-confirmed-email",
    ],
    ["no email", confirmed(undefined), "no-confirmed-email"],
    ["a blank email", confirmed("   "), "no-confirmed-email"],
    ["an email on no one's record", confirmed("eve@elsewhere.test"), "unmapped"],
  ] as const)("refuses %s", async (_case, profile, reason) => {
    const { identity, asked } = source(profile, { "ana@partake.test": "p-ana" });
    const result = await resolvePrincipal(identity, ana);
    expect(result).toMatchObject({ ok: false, reason });
    if (!result.ok) expect(result.reply).not.toBe("");
    if (reason !== "unmapped") expect(asked).toEqual([]);
  });

  it("refuses a deactivated account even when its email is mapped", async () => {
    const { identity } = source(
      { email: "ana@partake.test", emailConfirmed: true, deactivated: true },
      { "ana@partake.test": "p-ana" },
    );
    expect(await resolvePrincipal(identity, ana)).toMatchObject({
      ok: false,
      reason: "deactivated",
    });
  });

  it("lets a lookup failure throw", async () => {
    const identity: IdentitySource = {
      profile: async () => {
        throw new Error("slack down");
      },
      personByEmail: async () => "p-ana",
    };
    await expect(resolvePrincipal(identity, ana)).rejects.toThrow("slack down");
  });
});

describe("personFor", () => {
  it("returns the person, or undefined when the account would be refused", async () => {
    const people = { "ana@partake.test": "p-ana" };
    expect(await personFor(source(confirmed("ana@partake.test"), people).identity, ana)).toBe(
      "p-ana",
    );
    expect(
      await personFor(
        source({ email: "ana@partake.test", emailConfirmed: true, deactivated: true }, people)
          .identity,
        ana,
      ),
    ).toBeUndefined();
  });
});
