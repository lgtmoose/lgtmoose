// The app in its own container (NIC-1358). In a verify run's task the app runs in the
// repository's base image, beside the fetch and executor containers, and shares only /work with
// them. Fetch writes the app's start script there (`startScript`); the app container runs it
// with its output in a log file and writes its exit status beside it; the executor watches both
// (`containerApp`) where it would otherwise start the app itself.
import { open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Command, RunnerInput } from "./input.js";
import type { ExitInfo, OutputBuffer, RunningProcess } from "./process.js";

/**
 * Where the app container's files are, on the shared /work volume. The app container's command
 * (`VERIFY_APP_COMMAND` in infra/cdk) runs `start.sh` with its output in `app.log`, then writes
 * its exit status to `app.exit`.
 */
export const APP_DIR = "/work/run";
export const APP_FILES = { script: "start.sh", log: "app.log", exit: "app.exit" } as const;

/** How often the executor reads the app's log and looks for its exit. */
const POLL_MS = 250;

/** A word for /bin/sh, in single quotes: nothing in it is expanded. */
function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** A command as one line: a string runs with `/bin/sh -c`, as the runner runs it; argv as is. */
function line(command: Command): string {
  return typeof command === "string"
    ? `/bin/sh -c ${quote(command)}`
    : command.map((word) => quote(word)).join(" ");
}

/**
 * The script the app container runs: in the app's directory, with the input's environment, each
 * setup command to completion (the first that fails ends the script with its status), then the
 * start command in its place. The input schema refuses NUL, which a script can't hold.
 */
export function startScript(input: RunnerInput): string {
  const cwd = resolve(input.checkoutDir, input.app.cwd ?? ".");
  return [
    "set -e",
    `cd ${quote(cwd)}`,
    ...Object.entries(input.env).map(([name, value]) => `export ${name}=${quote(value)}`),
    ...(input.app.setup ?? []).map(line),
    `exec ${line(input.app.start)}`,
    "",
  ].join("\n");
}

/** The app as the run watches it: started elsewhere, seen through its files. */
export interface AppContainer {
  /** Starts reading the app's output into `output`; the result tells when the app exits. */
  attach(output: OutputBuffer): RunningProcess;
}

/**
 * The app container seen from the executor. Its log is read as it grows, into the run's output
 * buffer, which keeps its start and end as the runner's own pipes would. Its exit is the status
 * in `app.exit`, once that's a number. Stopping only stops watching: the task's end stops the
 * container.
 */
export function containerApp(dir: string = APP_DIR, pollMs: number = POLL_MS): AppContainer {
  return {
    attach(output) {
      let position = 0;
      let info: ExitInfo | undefined;
      let settle: (exit: ExitInfo) => void = () => undefined;
      const exited = new Promise<ExitInfo>((resolve) => (settle = resolve));
      let reading: Promise<void> = Promise.resolve();

      const readLog = async () => {
        let file;
        try {
          file = await open(join(dir, APP_FILES.log), "r");
        } catch {
          return; // Not there yet.
        }
        try {
          const buffer = Buffer.alloc(64 * 1024);
          for (;;) {
            const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
            if (bytesRead === 0) break;
            position += bytesRead;
            output.write(Buffer.from(buffer.subarray(0, bytesRead)));
          }
        } finally {
          await file.close();
        }
      };
      const readExit = async () => {
        if (info !== undefined) return;
        const text = await readFile(join(dir, APP_FILES.exit), "utf8").catch(() => "");
        // `echo $?` writes digits and a newline; anything else is still being written.
        const status = /^(\d{1,3})\n$/.exec(text)?.[1];
        if (status === undefined) return;
        info = { code: Number(status), signal: null };
        settle(info);
      };
      const tick = () => {
        // One read at a time: each takes up where the last stopped.
        // A read that fails is tried again on the next tick.
        reading = reading
          .then(async () => {
            await readExit();
            await readLog();
          })
          .catch(() => undefined);
        return reading;
      };
      const timer = setInterval(() => void tick(), pollMs);
      timer.unref();
      void tick();

      return {
        pid: undefined,
        exited,
        exitInfo: () => info,
        async stop() {
          clearInterval(timer);
          // What the app wrote last, before the output is read.
          await tick();
        },
      };
    },
  };
}
