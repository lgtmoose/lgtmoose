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
 * The config for commands that only read it, such as `auth` and `migrate`: `configPath`, or in
 * a checkout run under docker compose (no lgtmoose.config.ts, no LGTMOOSE_CONFIG), the compose
 * config, so `auth --mine --secrets-dir deploy/compose/secrets/person` needs no setup. Never for
 * `setup` or `deploy`, which write or deploy lgtmoose.config.ts.
 */
export async function readConfigPath(
  files: Pick<SetupFiles, "exists">,
  env: NodeJS.ProcessEnv = process.env,
  root: string = REPO_ROOT,
): Promise<string> {
  const path = resolve(root, env.LGTMOOSE_CONFIG ?? "lgtmoose.config.ts");
  if (env.LGTMOOSE_CONFIG !== undefined || (await files.exists(path))) return path;
  const compose = resolve(root, COMPOSE_CONFIG);
  return (await files.exists(compose)) ? compose : path;
}

const isJson = (path: string) => path.toLowerCase().endsWith(".json");

/** The disk, for commands that read or write lgtmoose.config.ts. */
export const nodeFiles: SetupFiles = {
  exists: (path) =>
    access(path).then(
      () => true,
      () => false,
    ),
  write: (path, content) => writeFile(path, content, "utf8"),
  // A .json config (docker compose's) is parsed as the runner reads it. Node 24 strips the types
  // from a .ts file on import, the same way `cdk synth` loads it.
  loadConfig: async (path) =>
    isJson(path)
      ? (JSON.parse(await readFile(path, "utf8")) as unknown)
      : ((await import(pathToFileURL(path).href)) as { default?: unknown }).default,
};

/**
 * Loads and validates lgtmoose.config.ts, or a .json config such as docker compose's without its
 * `$schema` (as the runner does), or undefined when there is none. Throws when it can't be read
 * or fails validation; each command decides what that means for it.
 */
export async function loadDeployConfig(
  files: Pick<SetupFiles, "exists" | "loadConfig">,
  path: string,
): Promise<DeployConfig | undefined> {
  if (!(await files.exists(path))) return undefined;
  let module: unknown;
  try {
    module = await files.loadConfig(path);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`Couldn't load ${path}: ${message}`, { cause: error });
  }
  return parseDeployConfig(isJson(path) ? withoutSchemaKey(module) : module, path);
}
