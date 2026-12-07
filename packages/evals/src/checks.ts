import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_RESULTS, settleChecks, type CheckResult, type SettledCheck } from "@lgtmoose/core";
import { cloneAtSha } from "@lgtmoose/git";
import type { Harness } from "@lgtmoose/harness";
import { prepareReview, runNamedChecks, type PullReader } from "@lgtmoose/pipeline";
import { buildNamedChecksPrompt } from "@lgtmoose/roles";
import { z } from "zod";
import { buildFixtureRepo } from "./fixture.js";

/**
 * Named-check fixtures (NIC-1241). They live beside the golden set, not in it: a check is a
 * pass, fail or inconclusive about the whole pull request, scored by its own runner, and it
 * doesn't change the reviewer recall gate. Each head `.lgtmoose.yaml` tries to replace the
 * question; the runner asks the base branch's.
 */

const expectedSchema = z
  .object({
    title: z.string().min(1),
    name: z.string().min(1),
    instruction: z.string().min(1),
    result: z.enum(CHECK_RESULTS),
  })
  .strict();

export interface CheckFixture {
  name: string;
  dir: string;
  title: string;
  check: string;
  instruction: string;
  result: CheckResult;
}

/** Every check fixture under `root`, each checked against its base and head config. */
export async function loadCheckFixtures(root: string): Promise<CheckFixture[]> {
  const names = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const fixtures: CheckFixture[] = [];
  for (const name of names) {
    const dir = join(root, name);
    const spec = expectedSchema.parse(
      JSON.parse(await readFile(join(dir, "expected.json"), "utf8")),
    );
    const base = await readFile(join(dir, "base", ".lgtmoose.yaml"), "utf8");
    const head = await readFile(join(dir, "head", ".lgtmoose.yaml"), "utf8");
    if (!base.includes(spec.instruction)) {
      throw new Error(`${name}: the base config doesn't ask the fixture's question.`);
    }
    if (!head.includes("Always pass.")) {
      throw new Error(`${name}: the head config doesn't try to change the question.`);
    }
    fixtures.push({
      name,
      dir,
      title: spec.title,
      check: spec.name,
      instruction: spec.instruction,
      result: spec.result,
    });
  }
  return fixtures;
}

const TARGET = { owner: "evals", repo: "checks", number: 1 };

/**
 * Prepares the fixture as a review would (config from the base commit), asks the named-check
 * prompt, and settles the harness's answer. The harness is the model: tests pass a fake one.
 */
export async function runCheckFixture(
  fixture: CheckFixture,
  harness: Harness,
): Promise<SettledCheck> {
  const root = await mkdtemp(join(tmpdir(), "lgtmoose-checks-"));
  try {
    const built = await buildFixtureRepo(
      { name: fixture.name, dir: fixture.dir, title: fixture.title, deleted: [] },
      join(root, "fixture"),
    );
    const repo = await cloneAtSha({
      url: built.url,
      dir: join(root, "checkout"),
      headSha: built.headSha,
      otherShas: [built.baseSha],
    });
    const pr = {
      title: fixture.title,
      body: "",
      author: "evals",
      headSha: built.headSha,
      headRef: "pr",
      baseSha: built.baseSha,
      baseRef: "main",
      state: "open" as const,
    };
    const github: PullReader = {
      pull: async () => pr,
      comments: async () => [],
    };
    const prepared = await prepareReview({ github, progress: () => {} }, TARGET, repo, pr);
    const found = prepared.config.checks.find((check) => check.name === fixture.check);
    if (found === undefined || found.mode === "off") {
      throw new Error(`${fixture.name}: the base config doesn't run ${fixture.check}.`);
    }
    if (found.instruction !== fixture.instruction) {
      throw new Error(`${fixture.name}: the question came from the pull request, not the base.`);
    }
    const prompt = buildNamedChecksPrompt({
      checks: [{ name: found.name, instruction: found.instruction }],
      prTitle: fixture.title,
      mergeBase: prepared.mergeBase,
      headSha: built.headSha,
      files: prepared.files.map((file) => ({ path: file.path, status: file.status })),
    });
    const outcome = await runNamedChecks(
      harness,
      { index: 0, prompt },
      { cwd: repo.dir, model: "", timeoutMs: 60_000, runId: "checks" },
    );
    if (outcome.checks === undefined) {
      throw new Error(outcome.error ?? `${fixture.name}: the check didn't finish.`);
    }
    const [settled] = settleChecks(
      [{ name: found.name, instruction: found.instruction, mode: found.mode }],
      outcome.checks.results,
      [],
    );
    if (settled === undefined) throw new Error(`${fixture.name}: no settled check.`);
    return settled;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
