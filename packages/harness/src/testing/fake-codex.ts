import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the fake `codex` does on one invocation. */
export interface FakeCodexResponse {
  /** JSONL events written to stdout, one per line. */
  lines?: readonly unknown[];
  /** Written to the `-o` file, like Codex's final message. */
  lastMessage?: string;
  stderr?: string;
  exitCode?: number;
  /** Replaces `$CODEX_HOME/auth.json`, like a token refresh. */
  writeAuth?: string;
  /** Keep running, after everything above, until this file exists. */
  waitForFile?: string;
  /** Ignore SIGTERM and never exit. */
  hang?: boolean;
}

export interface FakeCodexCall {
  argv: string[];
  env: Record<string, string>;
  stdin: string;
  cwd: string;
  /** `$CODEX_HOME/auth.json` as the fake found it, if there was one. */
  authJson?: string;
  /** The `--output-schema` file's contents, if one was passed. */
  outputSchema?: string;
}

/**
 * A stand-in `codex` binary: a Node script that records how it was called and replies with
 * canned output. Invocation n gets `responses[n]`, or the last one once they run out.
 */
export class FakeCodex {
  private constructor(
    readonly dir: string,
    readonly binaryPath: string,
  ) {}

  static async create(responses: readonly FakeCodexResponse[]): Promise<FakeCodex> {
    const dir = await mkdtemp(join(tmpdir(), "lgtmoose-fake-codex-"));
    const binaryPath = join(dir, "codex");
    const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const responses = ${JSON.stringify(responses)};
const callsFile = dir + "/calls.jsonl";
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const n = fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, "utf8").split("\\n").filter(Boolean).length
    : 0;
  const authPath = path.join(process.env.CODEX_HOME || "/nonexistent", "auth.json");
  const schemaPath = flag("--output-schema");
  fs.appendFileSync(
    callsFile,
    JSON.stringify({
      argv,
      env: process.env,
      stdin: input,
      cwd: process.cwd(),
      authJson: fs.existsSync(authPath) ? fs.readFileSync(authPath, "utf8") : undefined,
      outputSchema: schemaPath && fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath, "utf8") : undefined,
    }) + "\\n",
  );
  const r = responses[Math.min(n, responses.length - 1)];
  if (r.writeAuth !== undefined) fs.writeFileSync(authPath, r.writeAuth);
  // Like Codex, turn.completed reports the thread's running total, and \`exec resume\` starts
  // from the total saved for the thread: a response's usage is its own turn's. One of all zeros is
  // printed as it is, as Codex does when it had no figures.
  const totalsFile = dir + "/totals.json";
  const totals = fs.existsSync(totalsFile) ? JSON.parse(fs.readFileSync(totalsFile, "utf8")) : {};
  let thread = argv[1] === "resume" ? argv[argv.length - 2] : undefined;
  let total = thread === undefined ? undefined : totals[thread];
  for (const line of r.lines ?? []) {
    let event = line;
    if (line?.type === "thread.started") thread = line.thread_id;
    if (line?.type === "turn.completed" && line.usage && Object.values(line.usage).some((v) => v > 0)) {
      total = { ...total };
      for (const [k, v] of Object.entries(line.usage)) total[k] = (total[k] ?? 0) + v;
      event = { ...line, usage: total };
    }
    process.stdout.write(JSON.stringify(event) + "\\n");
  }
  if (thread !== undefined && total !== undefined) {
    totals[thread] = total;
    fs.writeFileSync(totalsFile, JSON.stringify(totals));
  }
  const out = flag("-o");
  if (r.lastMessage !== undefined && out) fs.writeFileSync(out, r.lastMessage);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.hang) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }
  process.exitCode = r.exitCode ?? 0;
  if (r.waitForFile) {
    const waiting = setInterval(() => {
      if (fs.existsSync(r.waitForFile)) clearInterval(waiting);
    }, 20);
  }
});
`;
    await writeFile(binaryPath, script);
    await chmod(binaryPath, 0o755);
    return new FakeCodex(dir, binaryPath);
  }

  async calls(): Promise<FakeCodexCall[]> {
    const file = join(this.dir, "calls.jsonl");
    if (!existsSync(file)) return [];
    return (await readFile(file, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeCodexCall);
  }

  async destroy(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}

/** A finished command's event, as Codex 0.166 prints it: any other exit than 0 is "failed". */
export function codexCommand(command: string, output: string, exitCode: number): unknown {
  return {
    type: "item.completed",
    item: {
      id: "item_1",
      type: "command_execution",
      command: `/bin/bash -lc '${command}'`,
      aggregated_output: output,
      exit_code: exitCode,
      status: exitCode === 0 ? "completed" : "failed",
    },
  };
}

/** All a command prints where the kernel refuses user namespaces, recorded from Codex 0.166. */
export const BWRAP_REFUSED =
  "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces. On e.g. debian this can be enabled with 'sysctl kernel.unprivileged_userns_clone=1'.\n";

/** The turn's own usage in `codexTurn`'s `turn.completed`. */
const CODEX_TURN_USAGE = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 };

/**
 * The events of a successful turn, with the answer as the agent's last message. `usage` is the
 * turn's own (the fake reports the thread's running total); `null` leaves it off.
 */
export function codexTurn(
  answer: string,
  threadId: string | null = "thread-1",
  usage: Record<string, number> | null = CODEX_TURN_USAGE,
): unknown[] {
  return [
    ...(threadId === null ? [] : [{ type: "thread.started", thread_id: threadId }]),
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: answer } },
    { type: "turn.completed", ...(usage === null ? {} : { usage }) },
  ];
}
