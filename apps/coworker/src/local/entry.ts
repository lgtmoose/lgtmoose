import { readFile } from "node:fs/promises";

/**
 * What the Compose services' entry files share (NIC-1925, NIC-1929). An entry file always starts
 * its service: nothing compares the module's path with `process.argv`, which a symlink would make
 * differ.
 */

/**
 * The environment with `COWORKER_CONFIG` read from the file `COWORKER_CONFIG_FILE` names, when
 * only the file is given: Compose mounts the config as a file, where the Lambdas get it inline.
 */
export async function withConfigFile(
  env: Readonly<Record<string, string | undefined>>,
  read: (file: string, encoding: "utf8") => Promise<string> = readFile,
): Promise<Readonly<Record<string, string | undefined>>> {
  const file = env.COWORKER_CONFIG_FILE;
  if (env.COWORKER_CONFIG !== undefined || file === undefined) return env;
  let config: string;
  try {
    config = await read(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(`The config file ${file} couldn't be read (${code}).`);
  }
  try {
    JSON.parse(config);
  } catch (error) {
    // Only where: the parser's message can quote the file, and someone may put a secret in it.
    const at = /line \d+ column \d+/.exec(errorMessage(error));
    throw new Error(`The config file ${file} is not JSON${at === null ? "" : ` (${at[0]})`}.`);
  }
  return { ...env, COWORKER_CONFIG: config };
}

/**
 * Calls `stop` once on the first SIGTERM or SIGINT, as `docker compose stop` or Ctrl-C sends. A
 * second signal while it runs does nothing more. A stop that fails is logged and the exit code is
 * 1. Returns a function that removes the handlers.
 */
export function stopOnSignals(stop: () => void | Promise<void>, name: string): () => void {
  let stopping: Promise<void> | undefined;
  const onSignal = () => {
    stopping ??= Promise.resolve()
      .then(stop)
      .then(
        () => console.log(`coworker: the ${name} stopped`),
        (error: unknown) => {
          console.error(`coworker: the ${name} didn't stop cleanly`, errorMessage(error));
          process.exitCode = 1;
        },
      );
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  return () => {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  };
}

/** Logs a failed start by its message only, which never quotes a secret, and exits with 1. */
export function failedStart(name: string, error: unknown): void {
  console.error(`coworker: the ${name} couldn't start:`, errorMessage(error));
  process.exitCode = 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
