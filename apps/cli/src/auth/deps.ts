import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { secretsDirPersonStore, secretsManagerPersonStore } from "@lgtmoose/person-credentials";
import { resolveGitHubToken } from "../review/token.js";
import { verifyGitHubIdentity } from "./identity.js";
import {
  composeConfigFromEnv,
  composeConfigPath,
  configPath,
  nodeFiles,
  readJsonConfig,
} from "../paths.js";
import type { AuthDeps, AuthPrompter } from "./auth.js";
import { createBedrockAccess } from "./bedrock.js";
import { createCredentialStore } from "./credential-store.js";
import { spawnInteractive, trapProcessSignals } from "./process.js";

async function inquirerAuthPrompter(): Promise<AuthPrompter> {
  const { confirm, password } = await import("@inquirer/prompts");
  return {
    // No `mask`: inquirer then echoes nothing at all, not even the length.
    password: (options) => password(options),
    confirm: (options) => confirm(options),
  };
}

/** The real thing: inquirer, AWS Secrets Manager and Bedrock, and the vendor CLIs. */
export async function defaultAuthDeps(): Promise<AuthDeps> {
  const fromEnv = composeConfigFromEnv();
  return {
    configPath: configPath(),
    composeConfigPath: composeConfigPath(),
    ...(fromEnv === undefined ? {} : { composeConfigFromEnv: fromEnv }),
    readJson: readJsonConfig,
    files: nodeFiles,
    prompter: await inquirerAuthPrompter(),
    credentials: createCredentialStore,
    bedrock: createBedrockAccess,
    run: spawnInteractive,
    trapSignals: trapProcessSignals,
    out: (text) => process.stdout.write(text),
    // pnpm runs the CLI from the repo root; INIT_CWD is where the person typed the command.
    readKeyFile: (path) => readFile(resolve(process.env.INIT_CWD ?? process.cwd(), path), "utf8"),
    personCredentials: (where) =>
      "region" in where
        ? secretsManagerPersonStore(new SecretsManagerClient({ region: where.region }), {
            warn: (message, fields) =>
              process.stderr.write(`Warning: ${message} (${JSON.stringify(fields)}).\n`),
          })
        : secretsDirPersonStore(resolve(process.env.INIT_CWD ?? process.cwd(), where.secretsDir)),
    whoAmI: async (allowedOrgs) =>
      verifyGitHubIdentity(fetch, await resolveGitHubToken(process.env), allowedOrgs),
  };
}
