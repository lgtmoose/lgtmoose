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
import { errorMessage, errorText } from "./errors.js";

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
 * The config `auth --mine --secrets-dir` reads, under docker compose: always `COMPOSE_CONFIG`.
 * Not LGTMOOSE_CONFIG: compose.yaml mounts this file at a fixed path in the runner, which never
 * sees the host's variable, and on the host that variable overrides the AWS deployment's
 * lgtmoose.config.ts. Never lgtmoose.config.ts, even when the checkout has both.
 */
export const COMPOSE_CONFIG_PATH = resolve(REPO_ROOT, COMPOSE_CONFIG);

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
 * (only `auth --mine --secrets-dir`, for docker compose's JSON config), the config is read with
 * it and loses its `$schema`, which isn't config; otherwise it's imported.
 */
export async function loadDeployConfig(
  files: Pick<SetupFiles, "exists" | "loadConfig">,
  path: string,
  options: { readJson?: ((path: string) => Promise<unknown>) | undefined } = {},
): Promise<DeployConfig | undefined> {
  if (!(await files.exists(path))) return undefined;
  const { readJson } = options;
  let module: unknown;
  try {
    module =
      readJson === undefined
        ? await files.loadConfig(path)
        : withoutSchemaKey(await readJson(path));
  } catch (error) {
    const hint = configImportHint(error);
    const message = hint === "" ? errorMessage(error) : `${errorText(error)}. ${hint}`;
    throw new Error(`Couldn't load ${path}: ${message}`, { cause: error });
  }
  return parseDeployConfig(module, path);
}

/**
 * What to do when a config outside the checkout can't import `@lgtmoose/config`: Node looks for
 * a package in the config's own folder and those above it, and only the checkout has it installed.
 * Empty for any other error.
 */
export function configImportHint(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") return "";
  if (!errorMessage(error).includes("'@lgtmoose/config'")) return "";
  return (
    "A config that imports @lgtmoose/config must be in a folder inside the LGTMoose checkout, " +
    "where the package is installed, or import only types from it (import type). See " +
    "docs/deploy-from-github-actions.md."
  );
}
