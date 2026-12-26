import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import {
  CDK_CONTEXT,
  SECRET_NAMES,
  STACK_NAMES,
  STACK_OUTPUTS,
  accessPolicy,
  checkApiModel,
  checkBedrockModel,
  describeModelProblem,
  planModelChecks,
  providerNeedsSecret,
  runtimeProvidersOf,
  sharedProviders,
  spendWarnings,
  type BedrockModelApi,
  type DeployConfig,
  type ModelCheckResult,
  type StatusGet,
} from "@lgtmoose/config";
import { CLI, loadDeployConfig } from "../paths.js";
import { PLACEHOLDER_WEBHOOK_URL, installUrl } from "../setup/manifest.js";
import { isPromptCancel, type Prompter } from "../setup/prompter.js";
import {
  ensureDashboardOAuth,
  readAppCredentials,
  readWebhookSecret,
  SecretScheduledForDeletion,
  type AppCredentials,
  type SetupSecretStore,
} from "../setup/secret-store.js";
import type { SetupFiles } from "../setup/setup.js";
import {
  isUpdatable,
  type ResourceChange,
  type StackInfo,
  type StackLookup,
} from "./aws-cloudformation.js";
import type { DatabaseControl } from "./aws-rds.js";
import { databaseMismatch, RESTORED_DATABASE_PREFIX } from "./restored-database.js";
import type { Cdk } from "./cdk.js";
import { coworkerQuotaNotes, type QuotaLister } from "./coworker-quotas.js";
import { appJwt, appSettingsUrl, type GitHubAppApi } from "./github-app.js";
import { errorMessage } from "../errors.js";

/** Everything deploy and destroy touch outside their own process. */
export interface DeployDeps {
  configPath: string;
  files: Pick<SetupFiles, "exists" | "loadConfig">;
  secrets: (region: string) => SetupSecretStore;
  stacks: (region: string) => StackLookup;
  database: (region: string) => DatabaseControl;
  /** The AWS account the current credentials use. */
  account: (region: string) => Promise<string>;
  cdk: (config: { configPath: string; region: string }) => Cdk;
  github: GitHubAppApi;
  prompter: Prompter;
  /** Progress for the person. Never receives a secret. */
  out: (text: string) => void;
  /**
   * Checks this checkout against the latest release before a deploy (`releaseNotice`): a
   * warning or a note to print, or nothing. Left out, no check runs.
   */
  releaseCheck?: () => Promise<string | undefined>;
  /**
   * The calls the model checks make (NIC-1121): Bedrock's control plane in the region, and a
   * status-only GET for the API-key providers. Left out, no model is checked.
   */
  models?: (region: string) => { bedrock: BedrockModelApi; get: StatusGet };
  /**
   * Lists a service's quotas in the region, for the coworker's Bedrock quota check (NIC-1491).
   * Left out, no quota is checked.
   */
  quotas?: (region: string) => QuotaLister;
  now?: () => Date;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export const DEPLOY_HELP = `Usage: lgtmoose deploy [--yes]

Deploys every LGTMoose stack to the account and region in lgtmoose.config.ts, bootstrapping
the CDK there the first time, then points the GitHub App's webhook at the new gateway.
Run it again after \`git pull\` to upgrade. It builds ARM64 container images, so Docker must be
running (on x86 Linux, with QEMU emulation for arm64).

Options:
  --yes   Don't stop to approve IAM and security group changes
  -h, --help
`;

export const DESTROY_HELP = `Usage: lgtmoose destroy [--purge] [--yes]

Deletes the LGTMoose stacks, the coworker's too. By default each database is kept as a final
snapshot, with the secret that unlocks it, and the artifact bucket is kept. The GitHub App and
its secrets stay, and so do a restore's copies of the coworker's database. The coworker's Slack
and API credentials are deleted: keep your own copy if you will deploy it again.

Options:
  --purge  Also delete the databases without a snapshot, their secrets and the bucket. Redeploys
           the Data and coworker stacks from this checkout first; CloudWatch logs expire on
           their own
  --yes    Don't ask for confirmation
  -h, --help
`;

class UsageError extends Error {}

function parseFlags(argv: readonly string[], withPurge: boolean) {
  try {
    const { values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
        ...(withPurge ? { purge: { type: "boolean" as const } } : {}),
      },
    });
    return {
      yes: values.yes === true,
      help: values.help === true,
      purge: (values as { purge?: boolean }).purge === true,
    };
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

async function loadConfig(deps: DeployDeps): Promise<DeployConfig> {
  const config = await loadDeployConfig(deps.files, deps.configPath);
  if (config === undefined) {
    throw new Error(`No config at ${deps.configPath}. Run ${CLI} setup first.`);
  }
  return config;
}

/** Everything deploy needs from Secrets Manager, checked before CloudFormation is touched. */
async function checkSecrets(config: DeployConfig, store: SetupSecretStore) {
  const app = await readAppCredentials(store);
  const webhook = await readWebhookSecret(store, app);
  if (webhook.problem !== undefined) {
    throw new Error(`${webhook.problem} Run ${CLI} setup and create a new App to fix it.`);
  }
  const webhookSecret = webhook.secret;
  /** Each provider's stored credential, for the model checks. Never printed. */
  const credentials = new Map<string, string>();
  // Personal providers have no deployment secret: each person stores their own.
  for (const provider of sharedProviders(config).filter(providerNeedsSecret)) {
    let value: string | undefined;
    try {
      value = await store.read(SECRET_NAMES.provider(provider.id));
    } catch (error) {
      if (!(error instanceof SecretScheduledForDeletion)) throw error;
      // `lgtmoose auth remove` did this; running auth again restores it with a new value.
      throw new Error(
        `Provider "${provider.id}" needs ${SECRET_NAMES.provider(provider.id)}, which is ` +
          `scheduled for deletion in ${config.region}. Run ${CLI} auth for it again ` +
          "to restore it, or remove the provider from the config.",
        { cause: error },
      );
    }
    if (value === undefined) {
      throw new Error(
        `Provider "${provider.id}" needs ${SECRET_NAMES.provider(provider.id)}, which doesn't ` +
          `exist in ${config.region}. Run ${CLI} auth for it, or remove it from the config.`,
      );
    }
    credentials.set(provider.id, value);
  }
  return { app, webhookSecret, credentials };
}

/**
 * Checks that every model the config pins can be called (NIC-1121): Bedrock models and
 * profiles in the deploy region, and each API key against its model. A model that can't is a
 * warning naming the provider, tiers, model and fix. The deploy goes ahead: another provider
 * may cover it, and model access can be granted after. Returns the warning, or nothing.
 */
export async function modelWarnings(
  config: DeployConfig,
  credentials: ReadonlyMap<string, string>,
  calls: { bedrock: BedrockModelApi; get: StatusGet },
): Promise<string | undefined> {
  const results: ModelCheckResult[] = [];
  // A personal provider's models run on people's own credentials, which deploy can't read.
  const plan = planModelChecks({ providers: sharedProviders(config) });
  // One at a time: Bedrock's control plane throttles bursts.
  for (const check of plan.checks) {
    if (check.kind === "bedrock") {
      results.push(await checkBedrockModel(calls.bedrock, check, config.region));
      continue;
    }
    const key = credentials.get(check.providerId);
    results.push(
      key === undefined
        ? { ...check, status: "unknown", problem: "couldn't check: no stored key" }
        : await checkApiModel(calls.get, check, key),
    );
  }
  const section = (status: "unavailable" | "unknown" | "unverified", head: string) => {
    const lines = results
      .filter((result) => result.status === status)
      .map((result) => `  - ${describeModelProblem(result)}`);
    return lines.length === 0 ? [] : [head, ...lines];
  };
  const warnings = [
    ...section("unavailable", "Warning: reviews on these models will fail until they're fixed:"),
    ...section("unknown", "Warning: these models couldn't be checked:"),
  ];
  const notes = [
    ...section(
      "unverified",
      "Note: these inference profiles are active, but model access couldn't be verified from this region:",
    ),
    ...(plan.skipped.length === 0
      ? []
      : [
          "Not checked:",
          ...plan.skipped.map(
            (skip) =>
              `  - ${skip.providerId} (${skip.tiers.join(", ")}): ${skip.model ?? "its default model"}: ${skip.reason.replace(/^not checked: /, "")}.`,
          ),
        ]),
  ];
  if (warnings.length === 0 && notes.length === 0) return undefined;
  const tail = warnings.length === 0 ? "" : "Deploying anyway.\n";
  return `${[...warnings, ...notes].join("\n")}\n${tail}`;
}

/**
 * Refuses a deploy whose coworker stack failed and holds a protected database (NIC-2350). A first
 * deploy that fails after creating the database can't roll back: its deletion protection blocks
 * that, and leaves the stack ROLLBACK_FAILED. The CDK then deletes the stack before it creates it
 * again, which fails the same way, leaves it DELETE_FAILED, and doesn't say what to do. With the
 * database gone or unprotected, that delete can work, so the CDK is left to it.
 */
async function checkCoworkerDeployable(config: DeployConfig, deps: DeployDeps): Promise<void> {
  if (!config.coworker.enabled) return;
  const stacks = deps.stacks(config.region);
  const coworker = await stacks.describe(STACK_NAMES.coworker);
  if (coworker?.status !== "ROLLBACK_FAILED" && coworker?.status !== "DELETE_FAILED") return;
  const rds = deps.database(config.region);
  const databases: string[] = [];
  for (const id of await stacks.physicalIds(STACK_NAMES.coworker, "AWS::RDS::DBInstance")) {
    if (await rds.isProtected(id)) databases.push(id);
  }
  if (databases.length === 0) return;
  throw new Error(
    `${STACK_NAMES.coworker} is ${coworker.status}, so CloudFormation can't update it, and it still ` +
      `holds the coworker's database ${databases.join(", ")}, whose deletion protection stops the ` +
      "CDK replacing the stack. Before you delete anything, follow docs/upgrading.md, Deleting a " +
      "leftover coworker stack by hand, from its first step: it says what the delete keeps and " +
      "what the next deploy starts with. To deploy the reviewer first, set coworker.enabled to " +
      "false. Nothing was deployed.",
  );
}

/**
 * Refuses a deploy that would replace the coworker's restored database in place (NIC-1772). A
 * property change that needs a new database instance makes CloudFormation build it again from the
 * snapshot `restoreFromSnapshot` names, losing every row written since the restore. The restore
 * guard (NIC-1730) only sees `restoreFromSnapshot` itself change, which renames the database, so
 * the change set lists the old one as removed, not replaced, and this check leaves it to the guard.
 * It reads a change set the CDK creates for the coworker's stack, and deletes it, however it ends.
 */
async function checkRestoredDatabaseKept(
  config: DeployConfig,
  deps: DeployDeps,
  cdk: Cdk,
  stacks: StackLookup,
): Promise<void> {
  if (!config.coworker.enabled) return;
  const coworker = await stacks.describe(STACK_NAMES.coworker);
  if (coworker === undefined) return;
  const held = await stacks.logicalIds(STACK_NAMES.coworker, "AWS::RDS::DBInstance");
  if (!held.some((id) => id.startsWith(RESTORED_DATABASE_PREFIX))) return;
  // A stack still changing, such as one deleting the old database after a restore, can't be
  // checked yet, and the deploy could run once it settles: refuse rather than go on unchecked.
  if (coworker.status.endsWith("_IN_PROGRESS")) {
    throw new Error(
      `${STACK_NAMES.coworker} is ${coworker.status}, so this deploy can't check that it keeps the ` +
        `coworker's restored database. Wait until it finishes, then deploy again. No LGTMoose stack was changed.`,
    );
  }
  // A failed stack CloudFormation can't update gets no change set; the deploy reports that itself.
  if (!isUpdatable(coworker.status)) return;

  deps.out("Checking that this deploy keeps the coworker's restored database…\n");
  const changeSetName = `lgtmoose-restore-check-${randomUUID()}`;
  let changes: ResourceChange[];
  try {
    await cdk.prepareChangeSet({ stack: STACK_NAMES.coworker, changeSetName });
    changes = (await stacks.changeSetChanges(STACK_NAMES.coworker, changeSetName)) ?? [];
  } catch (error) {
    throw new Error(
      `Couldn't check whether this deploy replaces the coworker's restored database: ` +
        `${errorMessage(error)} No LGTMoose stack was changed.`,
      { cause: error },
    );
  } finally {
    try {
      await stacks.deleteChangeSet(STACK_NAMES.coworker, changeSetName);
    } catch (error) {
      // Executing any change set on the stack deletes the others, so the deploy clears it later.
      deps.out(
        `Warning: couldn't delete change set ${changeSetName} on ${STACK_NAMES.coworker} ` +
          `(${errorMessage(error)}). The next deploy of the stack removes it.\n`,
      );
    }
  }

  // Conditional counts too: CloudFormation can't tell yet, and a wrong guess loses the rows.
  const replaced = changes.filter(
    (change) =>
      change.resourceType === "AWS::RDS::DBInstance" &&
      change.logicalId.startsWith(RESTORED_DATABASE_PREFIX) &&
      change.action === "Modify" &&
      (change.replacement === "True" || change.replacement === "Conditional"),
  );
  if (replaced.length === 0) return;
  const what = replaced
    .map((change) => {
      const verb = change.replacement === "True" ? "replaces" : "may replace";
      const why =
        change.replacedBy.length === 0 ? "" : ` (a change to ${joinList(change.replacedBy)})`;
      return `${verb} ${change.logicalId}${why}`;
    })
    .join("; ");
  const snapshot = config.coworker.restoreFromSnapshot;
  const from =
    snapshot === undefined
      ? "the snapshot it was restored from"
      : `snapshot ${snapshot}, which coworker.restoreFromSnapshot names`;
  throw new Error(
    `This deploy ${what}, the coworker's restored database, in ${STACK_NAMES.coworker}. ` +
      `CloudFormation would rebuild it from ${from}, back to the time the snapshot's data is ` +
      "from: every row written since the restore would be lost, and the rows of people forgotten " +
      "since then would be back, as would people removed from the people list since then. To " +
      "make this change, take a fresh snapshot of the coworker's database and restore from it in " +
      "the same deploy: name it in coworker.restoreFromSnapshot, with replaceRestoredDatabase set " +
      "to the text restoreFromSnapshot holds now, following docs/coworker-restore.md from step 1. " +
      "No LGTMoose stack was changed.",
  );
}

function jwtFor(app: AppCredentials, deps: DeployDeps): string {
  return appJwt(app.appId, app.privateKey, deps.now?.() ?? new Date());
}

async function deploy(flags: { yes: boolean }, deps: DeployDeps): Promise<string> {
  const config = await loadConfig(deps);
  // A restore of the snapshot replaceRestoredDatabase names builds the database the stack already
  // holds, so the key replaces nothing: it is left over from an earlier restore or attempt. Left
  // set, it lets a later deploy that drops or changes restoreFromSnapshot replace that database
  // without asking (NIC-1779).
  const replaced = config.coworker.replaceRestoredDatabase;
  if (
    config.coworker.enabled &&
    replaced !== undefined &&
    replaced === config.coworker.restoreFromSnapshot
  ) {
    throw new Error(
      `coworker.replaceRestoredDatabase is the same as coworker.restoreFromSnapshot ("${replaced}"), ` +
        "so this deploy replaces nothing. Remove replaceRestoredDatabase and deploy again: left " +
        "set, it lets a later deploy that removes or changes restoreFromSnapshot replace the " +
        "restored database without asking (docs/coworker-restore.md). Nothing was deployed.",
    );
  }
  const store = deps.secrets(config.region);
  const { app, webhookSecret, credentials } = await checkSecrets(config, store);
  if (config.dashboard) {
    // The dashboard API's copy of the OAuth client, so it never needs the App's private key.
    const oauth = await ensureDashboardOAuth(store);
    if (oauth !== "unchanged") {
      deps.out(
        `Stored the App's OAuth client in ${SECRET_NAMES.githubAppOAuth} for the dashboard.\n`,
      );
    }
  }
  await checkCoworkerDeployable(config, deps);
  const cdk = deps.cdk({ configPath: deps.configPath, region: config.region });

  const notice = await deps.releaseCheck?.();
  if (notice !== undefined) deps.out(notice);

  // Only what the deploy config says: a cap can also be a runtime setting, which it can't read.
  const spend = spendWarnings(
    {
      budgets: config.budgets,
      access: accessPolicy(config),
      providers: runtimeProvidersOf(config),
    },
    { deployFile: true, cloud: config.profile === "cloud" },
  );
  if (spend.length > 0) {
    deps.out(
      `Check what can run up spend:\n${spend.map((each) => `  - ${each.message}\n`).join("")}`,
    );
  }

  if (deps.models !== undefined) {
    deps.out("Checking that the configured models can be called…\n");
    try {
      const warning = await modelWarnings(config, credentials, deps.models(config.region));
      if (warning !== undefined) deps.out(warning);
    } catch (error) {
      deps.out(`Warning: couldn't check the models (${errorMessage(error)}). Deploying anyway.\n`);
    }
  }

  if (
    deps.quotas !== undefined &&
    config.coworker.enabled &&
    config.coworker.model?.provider === "bedrock"
  ) {
    deps.out("Checking the coworker's Bedrock quotas…\n");
    try {
      const note = await coworkerQuotaNotes(config, deps.quotas(config.region));
      if (note !== undefined) deps.out(note);
    } catch (error) {
      deps.out(
        `Warning: couldn't check the coworker's Bedrock quotas (${errorMessage(error)}). Deploying anyway.\n`,
      );
    }
  }

  // Every time, not just the first: it's a no-op when current, and a newer aws-cdk after
  // `git pull` can need a newer bootstrap stack.
  deps.out(`Bootstrapping the CDK in ${config.region} (quick when it's already done)…\n`);
  await cdk.bootstrap(await deps.account(config.region));
  // After the bootstrap: the CDK creates the change set through its bootstrap roles.
  await checkRestoredDatabaseKept(config, deps, cdk, deps.stacks(config.region));
  deps.out(`Deploying LGTMoose to ${config.region}…\n`);
  const outputs = await cdk.deploy({ stacks: "all", askToApprove: !flags.yes });
  const webhookUrl = outputs[STACK_NAMES.api]?.[STACK_OUTPUTS.api.githubWebhookUrl];
  if (webhookUrl === undefined) {
    throw new Error(
      `The deploy finished but ${STACK_NAMES.api} has no ${STACK_OUTPUTS.api.githubWebhookUrl} output.`,
    );
  }

  const jwt = jwtFor(app, deps);
  const info = await deps.github.getApp(jwt);
  if (info.id !== app.appId) {
    throw new Error(`GitHub says this key belongs to App ${info.id}, not ${app.appId}.`);
  }
  await deps.github.setWebhook(jwt, {
    url: webhookUrl,
    secret: webhookSecret,
    contentType: "json",
  });
  deps.out(`Pointed the webhook of GitHub App "${info.slug}" at ${webhookUrl}.\n`);
  if (app.webhookCreatedActive !== true) {
    // Setup before this version created the webhook inactive, and GitHub's API can't turn it on.
    deps.out(
      `This App was made by an earlier setup, with its webhook switched off. Tick "Active" ` +
        `under Webhook in ${appSettingsUrl(info)}, or GitHub won't send anything.\n`,
    );
  }

  // destroy turns protection off outside CloudFormation, so an interrupted destroy would leave
  // it off with a template that still says on. CloudFormation won't notice; put it back here.
  // Everything is live by now, so a failure here is a warning, not a failed deploy.
  const databaseIds: string[] = [];
  const databaseId = outputs[STACK_NAMES.data]?.[STACK_OUTPUTS.data.databaseIdentifier];
  if (databaseId !== undefined) databaseIds.push(databaseId);
  if (config.coworker.enabled) {
    // The coworker's stack has no output for its database (NIC-2237).
    try {
      databaseIds.push(
        ...(await deps
          .stacks(config.region)
          .physicalIds(STACK_NAMES.coworker, "AWS::RDS::DBInstance")),
      );
    } catch (error) {
      deps.out(
        `Warning: couldn't find the coworker's database to check its deletion protection ` +
          `(${errorMessage(error)}). Turn it on in the RDS console if an earlier destroy was ` +
          "interrupted.\n",
      );
    }
  }
  for (const databaseId of databaseIds) {
    try {
      await deps.database(config.region).setDeletionProtection(databaseId, true);
    } catch (error) {
      const message = errorMessage(error);
      deps.out(
        `Warning: couldn't check deletion protection on ${databaseId} (${message}). ` +
          "Turn it on in the RDS console if an earlier destroy was interrupted.\n",
      );
    }
  }

  const dashboard = outputs[STACK_NAMES.dashboard];
  const dashboardUrl = dashboard?.[STACK_OUTPUTS.dashboard.dashboardUrl];
  const callbackUrl = dashboard?.[STACK_OUTPUTS.dashboard.oauthCallbackUrl];
  const dashboardNote =
    dashboardUrl === undefined || callbackUrl === undefined
      ? ""
      : `
The dashboard is at ${dashboardUrl}. For its GitHub sign-in to work, add this
callback URL to the App (Callback URL, under Identifying and authorizing users) once:
  ${callbackUrl}
  in ${appSettingsUrl(info)}
`;

  return `
LGTMoose is deployed.

Install the App on the repositories it should review:
  ${installUrl(info.slug)}
${dashboardNote}
To upgrade later: git pull && ${CLI} deploy
`;
}

/**
 * What destroy says, before deleting anything, while coworker.restoreFromSnapshot is set: the
 * coworker's function logs and commands go with its stack, so step 1 of the restore runbook (the
 * pause, the log lines, and the replies of /coworker people list and /coworker spend) is
 * done first (NIC-1810, NIC-1834, NIC-1838). `nextDeploy` names the deploy that would restore.
 */
function restoreStepOneLine(nextDeploy: string): string {
  return (
    "Deleting the coworker's stack deletes its function logs and its commands: if " +
    `${nextDeploy} will restore from coworker.restoreFromSnapshot, first do step 1 of ` +
    "docs/coworker-restore.md, which includes: pause the coworker, save the log lines it lists " +
    "from the function logs, and keep the replies of /coworker people list and /coworker spend."
  );
}

/**
 * What `lgtmoose destroy` deletes of the coworker besides its database, --purge or not, and what
 * the next deploy needs done again (NIC-2351).
 */
const COWORKER_SECRETS_NOTE =
  "The coworker's chat secret (its Slack and API credentials) and the key that seals people's " +
  "sign-ins to sources aren't kept. After the next deploy with the coworker on, fill in the new " +
  "chat secret, and update the Slack app with the manifest at the new SlackAppManifestUrl output: " +
  "its URLs change (docs/coworker-slack-app.md). Until then the coworker can't answer or take " +
  "commands.";

/**
 * What a deploy with the coworker on does once its stack is gone while coworker.restoreFromSnapshot
 * names `snapshot`: it rebuilds the database from it and pauses the coworker (NIC-1790, NIC-1807).
 * `lead` says which deploy, and ends where "rebuilds" begins. Destroy's end and its coworker-off
 * refusal both say it (NIC-1848).
 */
function restoreRebuildNote(snapshot: string, lead: string): string {
  return `${lead} rebuilds the coworker's database from snapshot ${snapshot}, back to the time the snapshot's data is from: rows written after that time aren't in it, and the rows of people forgotten since then are back, as are people removed from the people list since then. It pauses the coworker until an admin runs /coworker resume. The coworker's function logs are deleted whenever its stack is, so the log lines needed to redo the changes made since that time, such as forgets and people list changes, are gone unless someone saved them. Unless you mean to restore, remove restoreFromSnapshot and replaceRestoredDatabase before that deploy for an empty database. To restore, read After the restore in docs/coworker-restore.md for what the rebuild changes before anyone runs /coworker resume, and keep the snapshot while the key names it.`;
}

/** A stack destroy switches to deleting its data before `cdk destroy --all`. */
interface PurgeTarget {
  stack: string;
  /** What the stack is called in messages. */
  label: string;
}

/** What the prompt calls the databases destroy found, or undefined for none (NIC-1793). */
function databasesPhrase(withData: boolean, withCoworker: boolean): string | undefined {
  if (withData && withCoworker) return "The databases (the reviewer's and the coworker's)";
  if (withCoworker) return "The coworker's database";
  if (withData) return "The database";
  return undefined;
}

/**
 * Whether a stack may still hold the template an earlier `destroy --purge` switched it to: it was
 * updated or deleted since it was created, and CloudFormation can't update it now, so destroy
 * can't switch it back. A stack whose create failed was never switched, but once a delete has
 * failed on it too, its status no longer shows that, so it is hedged as well (NIC-1793).
 */
function mayHoldPurgeTemplate(status: string): boolean {
  return !isUpdatable(status) && (status.startsWith("UPDATE_") || status.startsWith("DELETE_"));
}

/** "a", "a and b", "a, b and c"; "" for none. */
function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

async function destroy(flags: { yes: boolean; purge: boolean }, deps: DeployDeps): Promise<string> {
  const config = await loadConfig(deps);
  const stacks = deps.stacks(config.region);
  // `cdk destroy --all` deletes the coworker's stack with the others. Its database must be unprotected (and, with --purge, switched) first, and
  // that needs the stack in the app: one left from before `coworker.enabled` was turned off isn't.
  const coworker = await stacks.describe(STACK_NAMES.coworker);
  if (coworker !== undefined && !config.coworker.enabled) {
    // Deleting the stack by hand loses what step 1 of the restore runbook saves, as turning the
    // coworker back on and destroying does (NIC-1810, NIC-1834), so the line comes before both ways
    // out. It is printed here even for a stack with no database: its ids aren't read yet.
    // This refusal needs the coworker off, and a deploy with it off restores nothing.
    const snapshot = config.coworker.restoreFromSnapshot;
    const stepOne =
      snapshot === undefined
        ? ""
        : `${restoreStepOneLine("the next deploy with the coworker on")} `;
    // Either way out deletes the stack, so the next deploy with the coworker on restores. Destroy's
    // end says so too, but a stack deleted by hand never gets there (NIC-1848).
    const rebuild =
      snapshot === undefined
        ? ""
        : ` ${restoreRebuildNote(
            snapshot,
            `coworker.restoreFromSnapshot is set, so once ${STACK_NAMES.coworker} is deleted, either way, the next deploy with the coworker on`,
          )}`;
    throw new Error(
      `${STACK_NAMES.coworker} is still deployed in ${config.region}, but coworker.enabled is off, ` +
        `so ${CLI} destroy can't delete it. ${stepOne}Turn coworker.enabled back on and run ` +
        `${CLI} destroy again. Or, instead of turning it back on, delete ${STACK_NAMES.coworker} yourself, ` +
        `after turning off its database's deletion protection, or the delete fails. Once deleted, ` +
        `the stack keeps its database, if it has one, as a final snapshot, with the secret that ` +
        `unlocks it, until you delete them in the RDS console's Snapshots and Secrets Manager, ` +
        // A --purge that failed and couldn't switch the stack back leaves it set to delete its
        // database and secret, as destroy's end and docs/coworker-privacy.md say (NIC-1851).
        `unless an earlier ${CLI} destroy --purge that failed left the stack set to delete its ` +
        `data: then it keeps neither.${rebuild} Nothing was deleted.`,
    );
  }
  const coworkerDatabaseIds =
    coworker === undefined
      ? []
      : await stacks.physicalIds(STACK_NAMES.coworker, "AWS::RDS::DBInstance");
  // A destroy that deleted the coworker's database, keeping a final snapshot, and then failed
  // leaves it listed as deleted: the end of this run names it, though there's nothing to delete
  // (NIC-1863). A create that rolled back lists the database it deleted too, which never held the
  // coworker's data, so only a stack a deletion has started on counts them.
  const coworkerDatabasesNamed =
    coworker === undefined || !coworker.status.startsWith("DELETE_")
      ? coworkerDatabaseIds
      : await stacks.physicalIds(STACK_NAMES.coworker, "AWS::RDS::DBInstance", {
          includeDeleted: true,
        });
  const withCoworker = coworkerDatabaseIds.length > 0;
  // --purge switches the coworker's stack by redeploying it from this config. With
  // restoreFromSnapshot changed since the stack was last deployed, that deploy would restore or
  // replace its database partway through destroy, so refuse before anything changes (NIC-1860).
  // A stack CloudFormation can't update isn't switched.
  if (flags.purge && coworker !== undefined && withCoworker && isUpdatable(coworker.status)) {
    const mismatch = databaseMismatch(
      await stacks.logicalIds(STACK_NAMES.coworker, "AWS::RDS::DBInstance"),
      config.coworker.restoreFromSnapshot,
    );
    if (mismatch !== undefined) {
      throw new Error(
        `${CLI} destroy --purge first redeploys ${STACK_NAMES.coworker} from this config to ` +
          `delete its data, but ${mismatch}, so that deploy would restore or replace the ` +
          "coworker's database partway through destroy. Set coworker.restoreFromSnapshot back to " +
          "what the stack was last deployed with (unset, if it was never restored), or run " +
          `${CLI} destroy without --purge. Nothing was deleted.`,
      );
    }
  }
  // A set restoreFromSnapshot means a restore may have run, so its copies can outlive a coworker
  // stack deleted earlier, when destroy finds no coworker database (NIC-1811, NIC-1825).
  const restoreCopiesMayExist = withCoworker || config.coworker.restoreFromSnapshot !== undefined;
  const restoreCopiesLine =
    "Copies a restore made of the coworker's database, if any, are kept: see docs/coworker-restore.md, After the restore, and step 4 for a failed restore's leftovers.";
  // Describe both stacks before the prompt, so it names only what is still there: a rerun after a
  // failed destroy can find the Data stack already gone (NIC-1793).
  const data = await stacks.describe(STACK_NAMES.data);
  const outputs = data?.outputs ?? {};
  // A create that failed and couldn't roll back (the protected database blocks it) leaves the
  // stack with a database but no outputs.
  const databaseId =
    outputs[STACK_OUTPUTS.data.databaseIdentifier] ??
    (data === undefined
      ? undefined
      : (await stacks.physicalIds(STACK_NAMES.data, "AWS::RDS::DBInstance"))[0]);
  const withData = data !== undefined && databaseId !== undefined;
  const purgeTargets: (PurgeTarget & { status: string })[] = [];
  if (data !== undefined)
    purgeTargets.push({ stack: STACK_NAMES.data, label: "the Data stack", status: data.status });
  // A coworker stack with no database (a first create that rolled back) has no data to switch.
  if (coworker !== undefined && withCoworker) {
    purgeTargets.push({
      stack: STACK_NAMES.coworker,
      label: `${STACK_NAMES.coworker}`,
      status: coworker.status,
    });
  }
  const bothDatabases = withData && withCoworker;
  const databases = databasesPhrase(withData, withCoworker);
  let kept: string;
  if (flags.purge) {
    const deleted = [
      ...(databases === undefined
        ? []
        : [databases, bothDatabases ? "their secrets" : "its secret"]),
      ...(data === undefined ? [] : ["the artifact bucket"]),
    ];
    const deletedList = joinList(deleted);
    const deletedText =
      deletedList === "" ? "" : `${capitalize(deletedList)} will be deleted for good. `;
    let switched: string | undefined;
    if (purgeTargets.length === 2) switched = `the Data and ${STACK_NAMES.coworker} stacks are`;
    else if (purgeTargets[0] !== undefined) {
      switched =
        purgeTargets[0].stack === STACK_NAMES.data
          ? "the Data stack is"
          : `${STACK_NAMES.coworker} is`;
    }
    kept =
      deletedText +
      (switched === undefined
        ? ""
        : `First ${switched} redeployed from this checkout, to change ` +
          "what deletion keeps; a stack CloudFormation can't update keeps its data, and destroy " +
          "says so at the end. ") +
      "Postgres logs in CloudWatch expire on their own retention schedule.";
    // --purge deletes the stacks' data, not a restore's copies, which can hold forgotten people's
    // rows; say so before the prompt, as the line at the end does (NIC-1825).
    if (restoreCopiesMayExist) kept += ` ${restoreCopiesLine}`;
  } else {
    const bucketKept = data === undefined ? "" : "the artifact bucket is kept";
    const databasesKept =
      databases === undefined
        ? ""
        : `${databases} ${bothDatabases ? "are kept as final snapshots" : "is kept as a final snapshot"}`;
    const keptList = [databasesKept, bucketKept].filter((part) => part !== "").join(", and ");
    kept = keptList === "" ? "" : `${capitalize(keptList)}.`;
    // An earlier --purge that failed can leave a stack set to delete its data, and destroy can only
    // switch a stack back while CloudFormation can update it (NIC-1793).
    for (const target of purgeTargets) {
      if (!mayHoldPurgeTemplate(target.status)) continue;
      kept +=
        ` ${target.stack} is ${target.status}: if an earlier ${CLI} destroy --purge set it to ` +
        `delete its data, its database${target.stack === STACK_NAMES.data ? ", secret and artifact bucket" : " and secret"} may not be kept.`;
    }
    kept = kept.trim();
  }
  // The coworker's function logs and commands go with its stack. A restore later needs step 1 of
  // its runbook, so say so while it can still be done (NIC-1810, NIC-1838).
  // A coworker stack with no database (a first create that rolled back) has no functions or
  // commands to act on.
  if (coworkerDatabaseIds.length > 0 && config.coworker.restoreFromSnapshot !== undefined) {
    // With --yes there is no pause in which to save them, so don't ask for one.
    kept += flags.yes
      ? " The coworker's function logs are deleted with its stack: if the next deploy will " +
        "restore from coworker.restoreFromSnapshot, the log lines that step 1 of " +
        "docs/coworker-restore.md saves are gone unless someone saved them before."
      : ` ${restoreStepOneLine("the next deploy")}`;
  }
  deps.out(
    `This deletes the LGTMoose stacks in ${config.region}.${kept === "" ? "" : ` ${kept}`}\n`,
  );
  if (withCoworker) deps.out(`${COWORKER_SECRETS_NOTE}\n`);
  if (!flags.yes) {
    // --purge doesn't delete everything: among others, the GitHub App, its secrets and a restore's
    // copies stay, and a stack CloudFormation can't update keeps its data (NIC-1825, NIC-1827).
    const go = await deps.prompter.confirm({
      message: flags.purge ? "Delete the stacks and their data?" : "Delete the stacks?",
      default: false,
    });
    if (!go) return "Nothing was deleted.\n";
  }

  const cdk = deps.cdk({ configPath: deps.configPath, region: config.region });
  const context: Record<string, string> = { [CDK_CONTEXT.allowDatabaseDeletion]: "true" };
  if (flags.purge) context[CDK_CONTEXT.purge] = "true";

  // RDS refuses to delete a protected database, which would leave the stack in DELETE_FAILED.
  // Turn protection off straight through RDS: it works whatever state the stack is in
  // (DELETE_FAILED after an earlier attempt, say) and applies nothing from this checkout.
  const databaseIds = [...(withData ? [databaseId] : []), ...coworkerDatabaseIds];

  const database = deps.database(config.region);
  const found = new Set<string>();
  const protectionTouched: string[] = [];
  const purgeDeployed: PurgeTarget[] = [];
  const notSwitched: string[] = [];
  try {
    for (const id of databaseIds) {
      deps.out(`Turning off deletion protection on database ${id}…\n`);
      // Record first: a failure partway through (after the modify) must still be undone.
      protectionTouched.push(id);
      if ((await database.setDeletionProtection(id, false)) === "done") found.add(id);
    }
    if (flags.purge) {
      for (const target of purgeTargets) {
        if (!isUpdatable(target.status)) {
          notSwitched.push(
            `${target.stack} is ${target.status}, so it couldn't be switched to delete its data.`,
          );
          continue;
        }
        // Changing what deletion keeps needs a stack update. Record first: the update can finish
        // in CloudFormation while cdk still fails (an expired token while it waits), and the
        // failure path must still switch the stack back.
        deps.out(`Switching ${target.label} to delete its data…\n`);
        purgeDeployed.push(target);
        await cdk.deploy({
          stacks: [target.stack],
          exclusively: true,
          askToApprove: false,
          context,
        });
      }
    }
    await cdk.destroyAll(context);
  } catch (error) {
    // Leave what's still there as it was: stacks that keep their data, protected databases.
    const message = errorMessage(error);
    const notes: string[] = [];
    for (const target of purgeDeployed) {
      // Redeploying a stack that destroy already deleted would create a new, empty one, and
      // CloudFormation can't update one it's deleting or failed to delete.
      let now: StackInfo | undefined | "unknown";
      try {
        now = await stacks.describe(target.stack);
      } catch {
        now = "unknown";
      }
      if (now === undefined) {
        notes.push(
          `${target.stack} was already deleted, and its database may have gone with it, with no final snapshot.`,
        );
        continue;
      }
      if (now === "unknown") {
        notes.push(
          `Couldn't read ${target.stack} to switch it back: if it still exists, it may be set to delete its data, with no snapshot. Run ${CLI} deploy before anything deletes it.`,
        );
        continue;
      }
      if (now.status === "DELETE_IN_PROGRESS") {
        notes.push(
          `${target.stack} is being deleted, and its database may go with it, with no final snapshot.`,
        );
        continue;
      }
      if (now.status.endsWith("_IN_PROGRESS")) {
        // Its update may still turn deletion protection off after the loop below turns it on.
        notes.push(
          `${target.stack} is ${now.status}: wait for it to finish, then run ${CLI} deploy. Until then it may be set to delete its data with no snapshot, and its database's deletion protection may go off again.`,
        );
        continue;
      }
      if (!isUpdatable(now.status)) {
        notes.push(
          `${target.stack} is ${now.status}, so it couldn't be switched back: it may still be set to delete its data, with no snapshot.`,
        );
        continue;
      }
      notes.push(
        await cdk.deploy({ stacks: [target.stack], exclusively: true, askToApprove: false }).then(
          () => `Switched ${target.label} back to keeping its data.`,
          (restoreError: unknown) =>
            `${target.stack} may still be set to delete its data, with no snapshot (${errorMessage(restoreError)}). Run ${CLI} deploy before anything deletes it.`,
        ),
      );
    }
    for (const id of protectionTouched) {
      notes.push(
        await database.setDeletionProtection(id, true).then(
          (result) =>
            result === "done"
              ? `Turned deletion protection back on for database ${id}.`
              : `Database ${id} is already gone or being deleted.`,
          (restoreError: unknown) =>
            `Deletion protection is still off on ${id} (${errorMessage(restoreError)}); run ${CLI} deploy or turn it on in the RDS console.`,
        ),
      );
    }
    if (notes.length === 0) throw error;
    throw new Error(`${message} ${notes.join(" ")}`, { cause: error });
  }

  // Point the webhook back at the placeholder so GitHub stops calling a gateway that's gone.
  // Best effort: the stacks are already deleted, so a failure here shouldn't fail destroy.
  let webhookNote = "The App's webhook now points at a placeholder until the next deploy.";
  try {
    const app = await readAppCredentials(deps.secrets(config.region));
    await deps.github.setWebhook(jwtFor(app, deps), { url: PLACEHOLDER_WEBHOOK_URL });
  } catch (error) {
    const message = errorMessage(error);
    webhookNote = `Couldn't reset the App's webhook URL (${message}). GitHub will keep trying the old one until the next deploy.`;
  }

  const switched = new Set(purgeDeployed.map((target) => target.stack));
  const keptData = !switched.has(STACK_NAMES.data);
  const keptCoworker = !switched.has(STACK_NAMES.coworker);
  const lines = ["", `Deleted the LGTMoose stacks in ${config.region}.`];
  const keptLines: string[] = [];
  const dataLines: string[] = [];
  if (keptData) {
    if (databaseId !== undefined && found.has(databaseId)) {
      dataLines.push(
        `  final snapshot of database ${databaseId} (in the RDS console under Snapshots)`,
      );
    }
    const secretArn = outputs[STACK_OUTPUTS.data.databaseSecretArn];
    if (secretArn) dataLines.push(`  database credentials: ${secretArn}`);
    const bucket = outputs[STACK_OUTPUTS.data.artifactBucketName];
    if (bucket) dataLines.push(`  artifact bucket: ${bucket}`);
  }
  // A Data stack CloudFormation couldn't update at the start may still hold an earlier failed
  // --purge's template, which deletes its data with no snapshot, so its lines are hedged, as the
  // coworker's are (NIC-1793).
  const dataMayBeGone = data !== undefined && mayHoldPurgeTemplate(data.status);
  if (!dataMayBeGone) keptLines.push(...dataLines);
  // Destroy can't tell what a stack it didn't switch kept: an earlier run may have deleted the
  // database already, or switched the stack to delete its data. So it only says where to look.
  if (coworkerDatabasesNamed.length > 0 && keptCoworker) {
    keptLines.push(
      "  the coworker's database may be kept as a final snapshot, with the secret that unlocks it: check the RDS console's Snapshots and Secrets Manager",
    );
  }
  if (keptLines.length > 0) lines.push("Kept:", ...keptLines);
  if (dataMayBeGone && dataLines.length > 0) {
    lines.push(
      `May be kept: ${STACK_NAMES.data} was ${data.status} when destroy started, so an earlier ${CLI} destroy --purge may have set it to delete these with no snapshot. Check the RDS console's Snapshots, Secrets Manager and S3:`,
      ...dataLines,
    );
  }
  if (restoreCopiesMayExist) lines.push(restoreCopiesLine);
  if (coworkerDatabasesNamed.length > 0) lines.push(COWORKER_SECRETS_NOTE);
  // A coworker deploy with restoreFromSnapshot set builds its database from that snapshot, rows and
  // all, so the next deploy doesn't start the coworker empty (NIC-1790). With the coworker off, the
  // deploy that turns it on does (NIC-1807).
  const snapshot = config.coworker.restoreFromSnapshot;
  lines.push(
    `The GitHub App, ${SECRET_NAMES.githubApp} and ${SECRET_NAMES.githubWebhook} are kept. ${webhookNote}`,
    snapshot === undefined
      ? `${CLI} deploy starts again with a new, empty database.`
      : `${CLI} deploy starts the reviewer again with a new, empty database.`,
  );
  if (snapshot !== undefined) {
    lines.push(
      restoreRebuildNote(
        snapshot,
        "coworker.restoreFromSnapshot is still set, so the next deploy with the coworker on",
      ),
    );
    // The final snapshot a deletion kept is newer than the one the key names (NIC-1813). A
    // coworker stack --purge switched keeps none; one it couldn't switch still keeps it. The stack
    // can list a database this run didn't find (RDS still deleting it), and a deletion may keep no
    // snapshot, so the line names neither the run nor a snapshot (NIC-1837).
    if (coworkerDatabasesNamed.length > 0 && keptCoworker) {
      lines.push(
        `If a final snapshot of the coworker's database ${coworkerDatabasesNamed.join(", ")} was kept when it was deleted (the newest manual snapshot of that instance in the RDS console), naming it in restoreFromSnapshot, unless the key already names it, restores the data as of that deletion.`,
      );
    }
  }
  const purgeNote =
    notSwitched.length === 0
      ? ""
      : `\n${notSwitched.join(" ")} Anything listed as kept must be deleted by hand.\n`;
  return `${lines.join("\n")}\n${purgeNote}`;
}

async function runCommand(
  argv: readonly string[],
  getDeps: () => Promise<DeployDeps>,
  command: "deploy" | "destroy",
): Promise<CommandResult> {
  const help = command === "deploy" ? DEPLOY_HELP : DESTROY_HELP;
  let flags;
  try {
    flags = parseFlags(argv, command === "destroy");
  } catch (error) {
    if (error instanceof UsageError) {
      return { exitCode: 1, stdout: "", stderr: `${error.message}\n\n${help}` };
    }
    throw error;
  }
  if (flags.help) return { exitCode: 0, stdout: help, stderr: "" };

  const deps = await getDeps();
  try {
    const stdout = command === "deploy" ? await deploy(flags, deps) : await destroy(flags, deps);
    return { exitCode: 0, stdout, stderr: "" };
  } catch (error) {
    if (isPromptCancel(error))
      return { exitCode: 130, stdout: "", stderr: `${command} cancelled.\n` };
    const message = errorMessage(error);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${command === "deploy" ? "Deploy" : "Destroy"} failed: ${message}\n`,
    };
  }
}

/** `lgtmoose deploy`. */
export function runDeploy(argv: readonly string[], getDeps: () => Promise<DeployDeps>) {
  return runCommand(argv, getDeps, "deploy");
}

/** `lgtmoose destroy`. */
export function runDestroy(argv: readonly string[], getDeps: () => Promise<DeployDeps>) {
  return runCommand(argv, getDeps, "destroy");
}
