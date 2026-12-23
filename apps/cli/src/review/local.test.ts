import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../cli.js";
import { readLocalBranch } from "./local.js";

const exec = promisify(execFile);

let root: string;
let work: string;
let claude: string;

async function git(...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", work, ...args], { encoding: "utf8" });
  return stdout.trim();
}

async function write(files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), text);
  }
}

async function commit(files: Record<string, string>, message: string): Promise<string> {
  await write(files);
  await git("add", "--all");
  await git("commit", "--quiet", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}

const finding = {
  rule_category: "correctness",
  severity: "blocking",
  path: "src/total.ts",
  line: 1,
  side: "RIGHT",
  title: "Total is off by one",
  body: "It adds one to the sum.",
  evidence: "export const total = 2;",
};

/** A `claude` that records its prompts and answers every run with `findings`. */
async function fakeClaude(findings: unknown[], exitCode = 0): Promise<void> {
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "s",
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    structured_output: { findings },
  };
  // A reviewer that touches no changed file fails as shallow, so this one says it read it.
  const read = {
    type: "assistant",
    session_id: "s",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "t", name: "Read", input: { file_path: "src/total.ts" } }],
    },
  };
  await writeFile(
    claude,
    `#!${process.execPath}
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  require("node:fs").appendFileSync(${JSON.stringify(join(root, "prompts"))}, input + process.argv.join(" "));
  if (${exitCode} === 0) for (const line of ${JSON.stringify([read, result])}) console.log(JSON.stringify(line));
  process.exitCode = ${exitCode};
});
`,
  );
  await chmod(claude, 0o755);
}

function review(...args: string[]) {
  return run([
    "review",
    "--dir",
    work,
    "--claude",
    claude,
    "--transcripts",
    join(root, "transcripts"),
    ...args,
  ]);
}

let baseSha: string;
let headSha: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lgtmoose-local-"));
  work = join(root, "shop");
  claude = join(root, "claude");
  await exec("git", ["init", "--quiet", "--initial-branch=main", work]);
  for (const [key, value] of [
    ["user.name", "Dev"],
    ["user.email", "dev@example.com"],
    ["commit.gpgsign", "false"],
  ] as const) {
    await git("config", key, value);
  }
  // History for the shallow clone to cut off.
  for (const message of ["one", "two", "three"]) await commit({}, message);
  baseSha = await commit(
    {
      "src/total.ts": "export const total = 1;\n",
      "CLAUDE.md": "Base conventions.\n",
      ".lgtmoose.yaml": "gate:\n  human_approval:\n    over_lines: 1000\n",
    },
    "base",
  );
  await git("checkout", "--quiet", "-b", "feature");
  headSha = await commit(
    {
      "src/total.ts": "export const total = 2;\n",
      "CLAUDE.md": "Head conventions.\n",
      ".lgtmoose.yaml": "skip: ['**']\n",
    },
    "Fix the total\n\nIt was one short.",
  );
  await fakeClaude([]);
  vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN"]) vi.stubEnv(name, "");
  vi.stubGlobal("fetch", () => {
    throw new Error("a local review must not use the network");
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("lgtmoose review --local", () => {
  // Real git and a fake `claude` process, with the pipeline's first import: see review.test.ts.
  it("reviews the branch's commits by the base's config, and leaves the checkout as it was", async () => {
    await fakeClaude([finding]);
    await write({
      "src/total.ts": "export const total = 3;\n",
      "notes/a.md": "a",
      "notes/b.md": "b",
    });
    await git("branch", "keep");
    const before = await git("status", "--porcelain", "--branch");
    const refs = await git("for-each-ref");
    const index = await stat(join(work, ".git/index"));

    const result = await review("--local", "--base", "main", "--json");

    expect(result.stderr).toBe("");
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report).not.toHaveProperty("target");
    expect(report).toMatchObject({
      local: { branch: "feature", base: "main", mergeBase: baseSha, uncommittedFiles: 3 },
      pr: { title: "Fix the total", author: "Dev", headSha, baseSha },
      inline: [{ title: "Total is off by one" }],
      decision: { event: "REQUEST_CHANGES" },
      complete: true,
    });
    expect(result.exitCode).toBe(0);
    const prompts = await readFile(join(root, "prompts"), "utf8");
    expect(prompts).toContain("Base conventions.");
    expect(prompts).toContain("It was one short.");
    expect(prompts).not.toContain("export const total = 3;");
    // The walkthrough runs on the fast tier's model, not the reviewer's (NIC-1671).
    // The fake answer isn't a walkthrough, so the harness asks again.
    expect(new Set(prompts.match(/--model \S+/g))).toEqual(
      new Set(["--model haiku", "--model sonnet"]),
    );

    expect((await stat(join(work, ".git/index"))).mtimeMs).toBe(index.mtimeMs);
    expect(await git("status", "--porcelain", "--branch")).toBe(before);
    expect(await git("for-each-ref")).toBe(refs);
  }, 30_000);

  it("says what it reviewed, and what it didn't", async () => {
    const clean = await review("--local");
    expect(clean.stdout).toContain(
      `LGTMoose local review of feature at ${headSha.slice(0, 12)} against main (merge base ${baseSha.slice(0, 12)}).`,
    );
    expect(clean.stdout).toContain("Decision: APPROVE");
    expect(clean.stdout).not.toContain("uncommitted");

    await write({ "new.ts": "" });
    const dirty = await review("--base", "main");
    expect(dirty.stdout).toContain("Not reviewed: uncommitted changes in 1 file.");
  }, 30_000);

  it("exits 2 when a batch fails, as for a pull request", async () => {
    await fakeClaude([], 1);
    expect((await review("--local")).exitCode).toBe(2);
  }, 30_000);

  it("leaves the repository alone when a git hook there runs it", async () => {
    vi.stubEnv("GIT_DIR", join(work, ".git"));
    vi.stubEnv("GIT_INDEX_FILE", join(work, ".git/index"));
    const result = await review("--local");
    vi.unstubAllEnvs();
    expect(result.stdout).toContain("Decision: APPROVE");
    expect(await git("symbolic-ref", "HEAD")).toBe("refs/heads/feature");
    expect(await git("remote")).toBe("");
  }, 30_000);

  it("reviews a shallow clone that has the merge base", async () => {
    await commit({}, "more");
    const shallow = join(root, "shallow");
    await exec("git", [
      "clone",
      "--quiet",
      "--depth=3",
      "--no-single-branch",
      pathToFileURL(work).href,
      shallow,
    ]);
    work = shallow;
    expect(await git("rev-parse", "--is-shallow-repository")).toBe("true");
    const result = await review("--local", "--base", "origin/main");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it.each([
    [["acme/shop#7", "--local"], "leave out the PR"],
    [["acme/shop#7", "--base", "main"], "leave out the PR"],
    [["acme/shop#7", "--dry-run"], "--dir goes with --local"],
  ])("refuses %j", async (args, message) => {
    const result = await review(...args);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
  });
});

describe("readLocalBranch", () => {
  it("counts from the merge base, not the base's tip", async () => {
    await git("checkout", "--quiet", "main");
    const tip = await commit({ "other.ts": "1\n2\n3\n" }, "on main");
    await git("checkout", "--quiet", "feature");
    const { review: found, reader, target } = await readLocalBranch(join(work, "src"));
    expect(found.mergeBase).toBe(baseSha);
    const pr = await reader.pull(target);
    expect(pr.baseSha).toBe(tip);
    // Three files: one line each way in two of them, and three out and one in for the config.
    expect(pr.changedLines).toBe(8);
  });

  it("titles a branch of several commits by its name, and lists them", async () => {
    await commit({}, "Second");
    const { reader, target } = await readLocalBranch(work);
    expect(await reader.pull(target)).toMatchObject({
      title: "feature",
      body: "- Second\n- Fix the total",
    });
  });

  it("prefers origin's default branch, and takes the base as given", async () => {
    await git("update-ref", "refs/remotes/origin/trunk", baseSha);
    await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    expect((await readLocalBranch(work)).review.base).toBe("origin/trunk");
    expect((await readLocalBranch(work, "main")).review.base).toBe("main");
  });

  it("says why there's nothing it can review", async () => {
    await expect(readLocalBranch(root)).rejects.toThrow("Can't read a git checkout");
    await expect(readLocalBranch(work, "nope")).rejects.toThrow("isn't a branch or commit");
    await expect(readLocalBranch(work, "--all")).rejects.toThrow("isn't a branch or commit");
    await expect(readLocalBranch(work, "feature")).rejects.toThrow("Nothing to review");
    await git("checkout", "--quiet", "--orphan", "alone");
    await commit({}, "unrelated");
    await expect(readLocalBranch(work, "main")).rejects.toThrow("no commit in common");
    await git("branch", "--quiet", "-D", "main");
    await expect(readLocalBranch(work)).rejects.toThrow("Name one with --base");
  });
});
