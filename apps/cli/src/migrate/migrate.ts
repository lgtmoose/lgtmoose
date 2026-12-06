import { parseArgs } from "node:util";
import type { MigrateReport } from "@lgtmoose/person-credentials";
import { COMPOSE_RUNNER_UID } from "@lgtmoose/person-credentials";
import type { SetupFiles } from "../setup/setup.js";
import { CLI, loadDeployConfig } from "../paths.js";
import { errorMessage } from "../errors.js";

export const MIGRATE_HELP = `Usage: lgtmoose migrate person-secrets [options]

Moves each person's Claude token from the old name, lgtmoose/person/<user id>, to the personal
Claude provider's own, lgtmoose/person/<user id>/claude-personal, with its login and the date it
was first stored. The old secret is then removed the usual way (deleted after 7 days). Someone who
already stored a new one keeps it. Reviews read the old name until it's moved, so this can run at
any time. It prints user IDs and counts, never a value.

Options:
  --secrets-dir <dir>       docker compose's people's secrets directory
                            (deploy/compose/secrets/person), not AWS
  -h, --help
`;

/** Everything `lgtmoose migrate` touches outside its own process. */
export interface MigrateDeps {
  configPath: string;
  files: Pick<SetupFiles, "exists" | "loadConfig">;
  /** Moves the old secrets in the region, or in a compose secrets directory. */
  migrate: (
    where: { region: string } | { secretsDir: string },
  ) => Promise<MigrateReport & { runnerCannotRead?: string[] }>;
}

function report(result: MigrateReport & { runnerCannotRead?: string[] }): string {
  const lines = [
    `Moved ${result.migrated.length}: ${result.migrated.join(", ") || "none"}.`,
    `Already had a new one (old token removed): ${result.superseded.join(", ") || "none"}.`,
  ];
  for (const skip of result.skipped) lines.push(`Skipped user ${skip.userId}: ${skip.reason}.`);
  for (const warning of result.warnings) {
    lines.push(`Moved user ${warning.userId}, with a warning: ${warning.reason}.`);
  }
  if (result.runnerCannotRead !== undefined && result.runnerCannotRead.length > 0) {
    lines.push(
      `The runner (uid ${COMPOSE_RUNNER_UID}) can't read the moved files yet. Give them to it:`,
      `  sudo chown ${COMPOSE_RUNNER_UID} ${result.runnerCannotRead.join(" ")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export async function runMigrate(
  argv: readonly string[],
  getDeps: () => Promise<MigrateDeps>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let values: { help?: boolean; "secrets-dir"?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        "secrets-dir": { type: "string" },
      },
    }));
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: `${errorMessage(error)}\n\n${MIGRATE_HELP}` };
  }
  if (values.help) return { exitCode: 0, stdout: MIGRATE_HELP, stderr: "" };
  if (positionals[0] !== "person-secrets" || positionals.length > 1) {
    return { exitCode: 1, stdout: "", stderr: MIGRATE_HELP };
  }
  const deps = await getDeps();
  try {
    const secretsDir = values["secrets-dir"];
    let where: { region: string } | { secretsDir: string };
    if (secretsDir === undefined) {
      const config = await loadDeployConfig(deps.files, deps.configPath);
      if (config === undefined) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `No config at ${deps.configPath}. Run ${CLI} setup first.\n`,
        };
      }
      where = { region: config.region };
    } else {
      where = { secretsDir };
    }
    const result = await deps.migrate(where);
    // Someone not moved (skipped) needs a look: exit 1. A superseded old token isn't skipped.
    return {
      exitCode: result.skipped.length > 0 ? 1 : 0,
      stdout: report(result),
      stderr:
        result.skipped.length > 0
          ? `${result.skipped.length} not moved: see above, then run ${CLI} migrate person-secrets again.\n`
          : "",
    };
  } catch (error) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `migrate person-secrets failed: ${errorMessage(error)}\n`,
    };
  }
}
