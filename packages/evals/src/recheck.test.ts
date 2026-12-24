import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Harness, HarnessRunOptions } from "@lgtmoose/harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  loadRecheckScenarios,
  recheckTotals,
  renderRecheckMarkdown,
  runRecheckScenarios,
  type RecheckScenario,
} from "./recheck.js";

const SCENARIOS = fileURLToPath(new URL("../recheck", import.meta.url));

/**
 * A recheck with no model that answers each finding from the diff in its prompt: "fixed" when
 * the diff has `fix`, naming the file the diff changes when `names` is set. It stands in for the
 * model so CI checks the plumbing: the finding is picked, the prompt carries the change, and the
 * verdict goes through `fixedByRecheck`.
 */
function stubRecheck(
  fix: (prompt: string) => boolean,
  names: boolean,
): Harness & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    id: "stub-recheck",
    prompts,
    run: async <T>(options: HarnessRunOptions<T>) => {
      prompts.push(options.prompt);
      const file = /\+\+\+ b\/(\S+)/.exec(options.prompt)?.[1] ?? "";
      const fixed = fix(options.prompt);
      let reason = "The cited code still has the problem.";
      if (fixed) {
        reason = names
          ? `${file} now handles it before the cited code runs.`
          : "This looks handled now.";
      }
      return {
        output: options.schema.parse({ verdicts: [{ id: "F1", confirmed: !fixed, reason }] }),
        transcriptKey: "stub",
        usage: { costUsd: 0 },
      };
    },
  };
}

describe("the recheck scenarios", () => {
  let workRoot: string;
  let scenarios: RecheckScenario[];

  beforeAll(async () => {
    workRoot = await mkdtemp(join(tmpdir(), "lgtmoose-recheck-evals-"));
    scenarios = await loadRecheckScenarios(SCENARIOS);
  });

  afterAll(async () => {
    await rm(workRoot, { recursive: true, force: true });
  });

  it("has fixed and holding cases, protected categories among both", () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(4);
    expect(scenarios.some((s) => s.expect === "fixed")).toBe(true);
    expect(scenarios.some((s) => s.expect === "holds")).toBe(true);
  });

  it("picks each finding, sends its change, and scores a right answer as right", async () => {
    // Fixed where the later commit really fixes it: the router mounts requireAdmin, the
    // payment section turns the saved card into a token, the analytics bus tracks add_to_cart,
    // `registries` names one repository (as an entry, not in a comment).
    const harness = stubRecheck(
      (prompt) =>
        /\+.*requireAdmin\(exportUsers\)|\+.*tokenForSavedCard\(card|\+.*track\(\W*add_to_cart|^\+ {2}- github\.com\/acme\/release-tools$/m.test(
          prompt,
        ),
      true,
    );
    const scores = await runRecheckScenarios(scenarios, {
      harness,
      model: "stub",
      timeoutMs: 5_000,
      workRoot,
    });
    expect(scores.every((score) => score.checked && score.error === undefined)).toBe(true);
    expect(recheckTotals(scores)).toMatchObject({
      scenarios: scenarios.length,
      correct: scenarios.length,
      falseCloses: 0,
    });
    // The fix is in another file: the prompt carries that file's diff and the cited code.
    const savedCard = harness.prompts.find((prompt) => prompt.includes("tokenForSavedCard(card"));
    expect(savedCard).toContain("+++ b/src/checkout/PaymentSection.ts");
    expect(savedCard).toContain('<untrusted source="code" path="src/checkout/pay.ts"');
    expect(renderRecheckMarkdown(scores, "stub")).toContain("False closes: 0.");
  }, 120_000);

  it("says what registries means for a finding on .lgtmoose.yaml, and only there (NIC-2333)", async () => {
    const harness = stubRecheck(() => false, false);
    const run = (names: string[]) =>
      runRecheckScenarios(
        scenarios.filter((s) => names.includes(s.name)),
        { harness, model: "stub", timeoutMs: 5_000, workRoot },
      );
    await run(["registry-narrowed-to-one-repository", "registry-still-whole-host"]);
    expect(harness.prompts).toHaveLength(2);
    for (const prompt of harness.prompts) {
      // Outside every untrusted block, with nothing of the file in it.
      const trusted = prompt.replace(/<untrusted [^>]*>\n[\s\S]*?<\/untrusted>/g, "");
      expect(trusted).toContain("- `registries`: Extra package sources to trust");
      expect(trusted).not.toContain("release-tools");
      expect(trusted).not.toContain("npm.acme.example");
    }
    await run(["saved-card-still-ignored"]);
    expect(harness.prompts[2]).not.toContain("# Settings in");
  }, 60_000);

  it("closes a finding fixed in another folder on a full review (NIC-1123)", async () => {
    const full = scenarios.filter((s) => s.review === "full");
    expect(full.length).toBeGreaterThanOrEqual(1);
    const harness = stubRecheck((prompt) => /\+.*track\(\W*add_to_cart/.test(prompt), true);
    const scores = await runRecheckScenarios(full, {
      harness,
      model: "stub",
      timeoutMs: 5_000,
      workRoot,
    });
    expect(scores.map((score) => [score.checked, score.closed])).toEqual([[true, true]]);
    expect(harness.prompts[0]).toContain("+++ b/src/store/cart.ts");
    expect(harness.prompts[0]).toContain('<untrusted source="code" path="src/cart/CartContext.ts"');

    // A change to neither its file nor a related one: nothing could have fixed it, so a full
    // review doesn't pick it.
    const unrelated = await runRecheckScenarios(
      full.map((s) => ({
        ...s,
        later: { "src/analytics/track.ts": "export function track(): void {}\n" },
      })),
      { harness, model: "stub", timeoutMs: 5_000, workRoot },
    );
    expect(unrelated.map((score) => score.checked)).toEqual([false]);
  }, 60_000);

  it("keeps a protected finding open on a verdict that doesn't name its fix", async () => {
    const said = stubRecheck(() => true, false);
    const scores = await runRecheckScenarios(
      scenarios.filter(
        (s) => s.name === "export-guarded-by-router" || s.name === "tenant-filter-still-missing",
      ),
      { harness: said, model: "stub", timeoutMs: 5_000, workRoot },
    );
    expect(scores.map((score) => score.closed)).toEqual([false, false]);
    expect(scores.some((score) => score.falseClose)).toBe(false);
  }, 60_000);

  it("counts a run with no verdict for the finding as broken, not as a right holds", async () => {
    const silent: Harness = {
      id: "silent",
      run: async <T>(options: HarnessRunOptions<T>) => ({
        output: options.schema.parse({
          verdicts: [{ id: "F9", confirmed: true, reason: "Some other finding." }],
        }),
        transcriptKey: "silent",
        usage: { costUsd: 0 },
      }),
    };
    const scores = await runRecheckScenarios(
      scenarios.filter((s) => s.name === "saved-card-still-ignored"),
      { harness: silent, model: "stub", timeoutMs: 5_000, workRoot },
    );
    expect(scores[0]).toMatchObject({ closed: false, error: "the recheck gave no verdict for F1" });
    expect(recheckTotals(scores)).toMatchObject({ correct: 0, failed: 1 });

    // A fixed scenario that errored isn't a missed fix: nothing was decided.
    const fixed = await runRecheckScenarios(
      scenarios.filter((s) => s.name === "saved-card-fixed-by-caller"),
      { harness: silent, model: "stub", timeoutMs: 5_000, workRoot },
    );
    expect(fixed[0]).toMatchObject({ missedFix: false });
    expect(fixed[0]?.error).toBeDefined();
    expect(recheckTotals(fixed)).toMatchObject({ missedFixes: 0, failed: 1 });
  }, 60_000);

  it("counts a finding closed though it still holds as a false close", async () => {
    const scores = await runRecheckScenarios(
      scenarios.filter((s) => s.name === "saved-card-still-ignored"),
      { harness: stubRecheck(() => true, true), model: "stub", timeoutMs: 5_000, workRoot },
    );
    expect(recheckTotals(scores)).toMatchObject({ falseCloses: 1 });
    expect(renderRecheckMarkdown(scores, "stub")).toContain("**closed, but it still holds**");
  }, 60_000);

  it("doesn't count a scenario whose finding wasn't picked as right", () => {
    const unpicked = {
      name: "unpicked",
      expect: "holds" as const,
      protected: false,
      checked: false,
      closed: false,
      falseClose: false,
      missedFix: false,
    };
    expect(recheckTotals([unpicked])).toMatchObject({ scenarios: 1, correct: 0 });
    expect(renderRecheckMarkdown([unpicked], "stub")).toContain("not picked");
  });
});
