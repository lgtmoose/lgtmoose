import { resolve } from "node:path";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import {
  migratePersonSecretFiles,
  migratePersonSecrets,
  secretsManagerPersonStore,
} from "@lgtmoose/person-credentials";
import { configPath, nodeFiles } from "../paths.js";
import type { MigrateDeps } from "./migrate.js";

/** The real thing: Secrets Manager in the config's region, or the compose secrets directory. */
export function defaultMigrateDeps(): MigrateDeps {
  return {
    configPath: configPath(),
    files: nodeFiles,
    migrate: async (where) => {
      if ("secretsDir" in where) {
        // pnpm runs the CLI from the repo root; INIT_CWD is where the person typed the command.
        const dir = resolve(process.env.INIT_CWD ?? process.cwd(), where.secretsDir);
        return migratePersonSecretFiles(dir);
      }
      const client = new SecretsManagerClient({ region: where.region });
      const store = secretsManagerPersonStore(client, {
        warn: (message, fields) =>
          process.stderr.write(`Warning: ${message} (${JSON.stringify(fields)}).\n`),
      });
      return migratePersonSecrets(client, store);
    },
  };
}
