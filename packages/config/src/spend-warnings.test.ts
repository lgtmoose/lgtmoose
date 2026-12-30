import { describe, expect, it } from "vitest";
import type { RuntimeProvider } from "./runtime-settings.js";
import { spendWarnings } from "./spend-warnings.js";

const bedrock: RuntimeProvider = {
  harness: "claude-code",
  auth: "bedrock",
  credentials: "shared",
};
const plan: RuntimeProvider = {
  harness: "claude-code",
  auth: "oauth-token",
  credentials: "shared",
};
const mine: RuntimeProvider = { ...plan, credentials: "personal" };
const SHARED = { whenMissing: "notify", whenLimited: "shared", bots: "shared" } as const;
const BLOCKED = { whenMissing: "block", whenLimited: "next-personal", bots: "skip" } as const;

describe("spendWarnings (NIC-2606)", () => {
  it("says no monthly cap is set, and where to set one", () => {
    const [warning, ...rest] = spendWarnings({ budgets: {}, providers: { main: bedrock } });
    expect(rest).toEqual([]);
    expect(warning?.key).toBe("budgets.monthlyUsd");
    expect(warning?.message).toContain("Set budgets.monthlyUsd in the deploy config");
    expect(warning?.message).toContain("creates no alarm");
    expect(warning?.message).toContain("the only alarm, on AWS, is for a sudden rise");
  });

  it("says only what the deploy config shows, since a cap may be set at runtime", () => {
    const config = { budgets: {}, providers: { main: bedrock } };
    const [warning] = spendWarnings(config, { deployFile: true });
    expect(warning?.message).toContain("There's none in the deploy config");
    expect(warning?.message).toContain("the only alarm is for a sudden rise");
    expect(warning?.message).toContain("`lgtmoose settings` caps spend, but creates no alarm.");
  });

  it("says a cap set only at runtime creates no alarm (NIC-2609)", () => {
    const capped = { budgets: { monthlyUsd: 50 }, providers: { main: bedrock } };
    const [warning, ...rest] = spendWarnings(capped, { runtimeCapOnly: true });
    expect(rest).toEqual([]);
    expect(warning?.key).toBe("budgets.monthlyUsd");
    expect(warning?.message).toContain("set only as a runtime setting");
    // Docker compose has no alarms to promise.
    expect(warning?.message).toContain("On AWS, ");
    // With a cap in the deploy config, or nothing billed, there's nothing to say.
    expect(spendWarnings(capped)).toEqual([]);
    expect(spendWarnings({ ...capped, providers: { plan } }, { runtimeCapOnly: true })).toEqual([]);
  });

  it("names each access setting that sends reviews to a billed provider, and who pays", () => {
    const providers = { mine, main: bedrock, plan };
    const warned = spendWarnings({ budgets: { monthlyUsd: 0 }, access: SHARED, providers });
    expect(warned.map((warning) => warning.message)).toEqual([
      'access.whenMissing is "notify": reviews for an author with no credential of their own can run on main (billed to AWS).',
      'access.whenLimited is "shared": reviews whose author\'s own credential hit a limit or was refused can run on main (billed to AWS).',
      'access.bots is "shared": reviews of pull requests from bots and forks can run on main (billed to AWS).',
    ]);
  });

  it("is quiet when nothing shared is billed, or the access settings change nothing", () => {
    const capped = { monthlyUsd: 100 };
    expect(spendWarnings({ budgets: {}, access: SHARED, providers: { mine, plan } })).toEqual([]);
    // Billed, but to the person whose key it is.
    const ownKey: RuntimeProvider = { ...mine, auth: "api-key" };
    expect(spendWarnings({ budgets: {}, access: SHARED, providers: { ownKey, plan } })).toEqual([]);
    expect(
      spendWarnings({ budgets: capped, access: BLOCKED, providers: { mine, bedrock } }),
    ).toEqual([]);
    expect(spendWarnings({ budgets: capped, access: SHARED, providers: { bedrock } })).toEqual([]);
    expect(spendWarnings({ budgets: capped, providers: { mine, bedrock } })).toEqual([]);
  });
});
