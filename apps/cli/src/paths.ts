import { access, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLI_COMMAND,
  parseDeployConfig,
  withoutSchemaKey,
  type DeployConfig,
} from "@lgtmoose/config";
import type { SetupFiles } from "./setup/setup.js";
import { errorMessage } from "./errors.js";

// apps/cli/{src,dist}/ → repo root, the same place infra/cdk/lib/load-config.ts looks.
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * How messages tell the person to run the CLI. It only runs from a checkout of this repo
 * (config and CDK paths resolve from REPO_ROOT), where the root package script is how it's
 * started, so this matches the README and every other message.
 */
export const CLI = CLI_COMMAND;

/** Honours LGTMOOSE_CONFIG the same way `cdk synth` does, so both agree on the file. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(REPO_ROOT, env.LGTMOOSE_CONFIG ?? "lgtmoose.config.ts");
}

/** Docker compose's config, from the repo root: JSON, which the runner reads. */
export const COMPOSE_CONFIG = "deploy/compose/lgtmoose.config.json";

/**
 * LGTMOOSE_CONFIG as docker compose's runner reads it: trimmed, and unset when that leaves it
 * empty (`process.env.LGTMOOSE_CONFIG?.trim() || default` there).
 */
export function composeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.LGTMOOSE_CONFIG?.trim() || undefined;
}

/**
 * The config `auth --mine --secrets-dir` reads, under docker compose: LGTMOOSE_CONFIG when it's
 * set and not empty or only whitespace (`composeConfigFromEnv`, as the runner reads it), else
 * `COMPOSE_CONFIG`. Never lgtmoose.config.ts, which is the AWS deployment's even when the
 * checkout has both.
 */
export function composeConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(REPO_ROOT, composeConfigFromEnv(env) ?? COMPOSE_CONFIG);
}

/** Reads a JSON config, such as docker compose's, as the runner does. */
export async function readJsonConfig(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

/** The disk, for commands that read or write lgtmoose.config.ts. */
export const nodeFiles: SetupFiles = {
  exists: (path) =>
    access(path).then(
      () => true,
      () => false,
    ),
  write: (path, content) => writeFile(path, content, "utf8"),
  // Node 24 strips the types from a .ts file on import, the same way `cdk synth` loads it.
  loadConfig: async (path) =>
    ((await import(pathToFileURL(path).href)) as { default?: unknown }).default,
};

/**
 * Loads and validates lgtmoose.config.ts, or undefined when there is none. Throws when it can't
 * be imported or fails validation; each command decides what that means for it. With `readJson`
 * (only `auth --mine --secrets-dir`, for docker compose), a .json config is read with it and
 * loses its `$schema`, as the runner reads it; other commands only import a config.
 */
export async function loadDeployConfig(
  files: Pick<SetupFiles, "exists" | "loadConfig">,
  path: string,
  options: { readJson?: ((path: string) => Promise<unknown>) | undefined } = {},
): Promise<DeployConfig | undefined> {
  if (!(await files.exists(path))) return undefined;
  const readJson = path.toLowerCase().endsWith(".json") ? options.readJson : undefined;
  let module: unknown;
  try {
    module =
      readJson === undefined
        ? await files.loadConfig(path)
        : withoutSchemaKey(await readJson(path));
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`Couldn't load ${path}: ${message}`, { cause: error });
  }
  return parseDeployConfig(module, path);
}
