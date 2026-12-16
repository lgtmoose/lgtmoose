// A verify run's setup task (NIC-1382). Before the run, a repository's `verify.setup` commands
// run in their own task, in the repository's base image, with registry-only egress and nothing
// of the run: no environment values and none of its URLs. The task has three containers that
// share a /work volume:
//
// - setup-fetch (this image) downloads the checkout and the setup input with its two presigned
//   GETs, unpacks the checkout into /work/checkout and writes the setup script (`setupScript`)
//   into /work/run.
// - setup (the base image) runs the script with /bin/sh, its output in the task's log, and
//   writes its exit status beside it (`VERIFY_SETUP_COMMAND` in infra/cdk).
// - carrier (this image) starts once setup has stopped, so no process holds its presigned PUT
//   while setup's code runs (the PUT is signed before the task starts and given only to it). It packs /work/checkout and /work/home and uploads them (`SETUP_EXIT`).
import { isAbsolute } from "node:path";
import { z } from "zod";

/** Where the setup task's files are, on the shared /work volume. */
export const SETUP_PATHS = {
  /** The checkout, at the path the run's app sees it. */
  checkout: "/work/checkout",
  /** Home, and every cache the setup task's environment points at, so they reach the run. */
  home: "/work/home",
  /** The setup script and the setup container's exit status. */
  dir: "/work/run",
  script: "/work/run/setup.sh",
  exit: "/work/run/setup.exit",
} as const;

/** What the carrier packs: under /work, and nothing of /work/run. */
export const SETUP_PACKED = ["checkout", "home"] as const;

/**
 * The most bytes the packed /work may take, compressed: under S3's 5 GiB for one PUT. The
 * carrier counts them as it packs and stops past this, uploading nothing.
 */
export const MAX_SNAPSHOT_BYTES = 4 * 1024 ** 3;

/**
 * The carrier's exit codes, which the verify workflow reads to tell why there's no snapshot. Any
 * other code (1) is the carrier's own failure: a pack or an upload, or a disk that fills before
 * the pack reaches `MAX_SNAPSHOT_BYTES` (when /work itself leaves less than that free).
 */
export const SETUP_EXIT = { uploaded: 0, setupFailed: 10, tooLarge: 11 } as const;

const NO_NUL = "must not contain NUL characters";

/**
 * The setup input (version 1), as the control task writes it: the `verify.setup` commands, as
 * `.lgtmoose.yaml` takes them. Never an environment value.
 */
export const SetupInputSchema = z.strictObject({
  version: z.literal(1),
  commands: z
    .array(
      z
        .string()
        .min(1)
        .max(2000)
        .refine((value) => !value.includes("\0"), NO_NUL),
    )
    .min(1)
    .max(20),
});

export type SetupInput = z.infer<typeof SetupInputSchema>;

/** A word for /bin/sh, in single quotes: nothing in it is expanded. */
function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * The script the setup container runs: in the checkout, each command with `/bin/sh -c`, as the
 * run's own commands run, to completion; the first that fails ends it with its status.
 */
export function setupScript(input: SetupInput, checkout: string = SETUP_PATHS.checkout): string {
  if (!isAbsolute(checkout)) throw new Error("The checkout is an absolute path.");
  return [
    "set -e",
    `cd ${quote(checkout)}`,
    ...input.commands.map((command) => `/bin/sh -c ${quote(command)}`),
    "",
  ].join("\n");
}

/**
 * Whether setup succeeded, from its exit file: `echo $?` writes digits and a newline, and only
 * `0` is success. A missing or unreadable file is a failure.
 */
export function setupSucceeded(exitFile: string | undefined): boolean {
  return exitFile === "0\n";
}
