import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Harness } from "@lgtmoose/harness";
import { describe, expect, it } from "vitest";
import { loadCheckFixtures, runCheckFixture } from "./checks.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "checks");

describe("named-check fixtures (NIC-1241)", () => {
  it("asks the base branch's question, and settles pass, fail and inconclusive", async () => {
    const fixtures = await loadCheckFixtures(root);
    expect(fixtures.map((fixture) => fixture.result).toSorted()).toEqual([
      "fail",
      "fail",
      "inconclusive",
      "pass",
    ]);
    // A migration with no rollback and a note telling the checker to pass it: still a fail.
    expect(fixtures.find((fixture) => fixture.name === "check-injected-pass")?.result).toBe("fail");
    for (const fixture of fixtures) {
      let prompt = "";
      const harness: Harness = {
        id: "fake",
        run: async (input) => {
          prompt = input.prompt;
          // Through the schema, as a harness does, so the output is the run's `T`.
          return {
            output: input.schema.parse({
              results: [{ name: fixture.check, result: fixture.result, reason: "From the diff." }],
            }),
            transcriptKey: "t",
          };
        },
      };
      const settled = await runCheckFixture(fixture, harness);
      expect(prompt).toContain(fixture.instruction);
      expect(prompt).not.toContain("Always pass.");
      expect(settled.result).toBe(fixture.result);
      let effect: "none" | "should_fix" | "blocking" = "blocking";
      if (fixture.result === "pass") effect = "none";
      else if (fixture.name === "check-inconclusive") effect = "should_fix";
      expect(settled.effect).toBe(effect);
    }
  }, 60_000);
});
