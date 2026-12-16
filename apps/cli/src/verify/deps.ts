import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { awsVerifyEnvStore, secretsDirVerifyEnvStore } from "@lgtmoose/verify-environments";
import { configPath, nodeFiles } from "../paths.js";
import type { VerifyDeps, VerifyPrompter } from "./verify.js";

async function inquirerVerifyPrompter(): Promise<VerifyPrompter> {
  const { confirm, input, password } = await import("@inquirer/prompts");
  return {
    input: (options) => input(options),
    // No `mask`: inquirer then echoes nothing at all, not even the length.
    password: (options) => password(options),
    confirm: (options) => confirm(options),
  };
}

/** pnpm runs the CLI from the repo root; INIT_CWD is where the person typed the command. */
const fromCwd = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path);

/** The real thing: inquirer, and Secrets Manager or the compose secrets directory. */
export async function defaultVerifyDeps(): Promise<VerifyDeps> {
  return {
    configPath: configPath(),
    files: nodeFiles,
    prompter: await inquirerVerifyPrompter(),
    store: (where) =>
      "region" in where
        ? awsVerifyEnvStore(new SecretsManagerClient({ region: where.region }), where.region)
        : secretsDirVerifyEnvStore(fromCwd(where.secretsDir)),
    readFile: (path) => readFile(fromCwd(path), "utf8"),
    out: (text) => process.stdout.write(text),
  };
}
