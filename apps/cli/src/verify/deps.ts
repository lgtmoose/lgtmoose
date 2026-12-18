import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SSMClient } from "@aws-sdk/client-ssm";
import {
  awsVerifyEnvStore,
  awsVerifySecretStore,
  awsVerifySettingStore,
  secretsDirVerifyEnvStore,
  secretsDirVerifySecretStore,
  settingsDirVerifySettingStore,
} from "@lgtmoose/verify-environments";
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

/** All of stdin, for `--value-stdin`. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The real thing: inquirer, and Secrets Manager and SSM Parameter Store, or the compose secrets
 * and settings directories.
 */
export async function defaultVerifyDeps(): Promise<VerifyDeps> {
  return {
    configPath: configPath(),
    files: nodeFiles,
    prompter: await inquirerVerifyPrompter(),
    store: (where) =>
      "region" in where
        ? awsVerifyEnvStore(new SecretsManagerClient({ region: where.region }), where.region)
        : secretsDirVerifyEnvStore(fromCwd(where.secretsDir)),
    variableStores: (where) =>
      "region" in where
        ? {
            settings: awsVerifySettingStore(new SSMClient({ region: where.region }), where.region),
            secrets: awsVerifySecretStore(
              new SecretsManagerClient({ region: where.region }),
              where.region,
            ),
          }
        : {
            settings: settingsDirVerifySettingStore(fromCwd(where.settingsDir)),
            secrets: secretsDirVerifySecretStore(fromCwd(where.secretsDir)),
          },
    readFile: (path) => readFile(fromCwd(path), "utf8"),
    readStdin,
    stdinIsTerminal: () => process.stdin.isTTY === true,
    out: (text) => process.stdout.write(text),
  };
}
