import { App, Tags, type Environment } from "aws-cdk-lib";
import type { ICertificate } from "aws-cdk-lib/aws-certificatemanager";
import { Alarm } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import type { ITopic } from "aws-cdk-lib/aws-sns";
import {
  CDK_CONTEXT,
  chainConfigEnv,
  cloudAuthRefusal,
  STACK_NAMES,
  egressAllowlist,
  modelFor,
  personalProviders,
  providerChain,
  roleProvider,
  runtimeFileOf,
  runtimeProvidersOf,
  sharedProviders,
  verifyRunsPolicy,
  verifyRunsProp,
  verifySetupHosts,
  type DeployConfig,
  type ProviderConfig,
} from "@lgtmoose/config";
import { ApiStack } from "./api-stack.js";
import { CoworkerStack } from "./coworker-stack.js";
import { DashboardStack } from "./dashboard-stack.js";
import { DATABASE_NAME, DataStack, resolveLogRetention } from "./data-stack.js";
import type { LambdaEntry } from "./lambda.js";
import { MetaStack } from "./meta-stack.js";
import { NetworkStack } from "./network-stack.js";
import { ProxyStack, VERIFY_SETUP_PROXY_URL } from "./proxy-stack.js";
import { ALLOW_UNVERIFIED_GROK_BUILD_ENV } from "./sandbox-image.js";
import { WorkflowStack } from "./workflow-stack.js";

export const LGTMOOSE_VERSION = "0.0.0";

/** CDK context flag (`-c lgtmoose:allowDatabaseDeletion=true`) that `lgtmoose destroy` sets. */
export const ALLOW_DATABASE_DELETION = CDK_CONTEXT.allowDatabaseDeletion;
/** CDK context flag (`-c lgtmoose:purge=true`) that `lgtmoose destroy --purge` sets. */
export const PURGE_DATA = CDK_CONTEXT.purge;

/** Context values from `-c` arrive as strings; from cdk.json or tests they may be booleans. */
function isTrue(value: unknown): boolean {
  return value === true || value === "true";
}

export interface LgtmooseAssetOverrides {
  repoRoot?: string;
  migrationsDir?: string;
  migrateHandler?: LambdaEntry;
  gatewayHandler?: LambdaEntry;
  proxyDir?: string;
  dispatchHandler?: LambdaEntry;
  conversationHandler?: LambdaEntry;
  reconcileHandler?: LambdaEntry;
  queueRefreshHandler?: LambdaEntry;
  learningsSyncHandler?: LambdaEntry;
  credentialHealthHandler?: LambdaEntry;
  presignHandler?: LambdaEntry;
  brokerHandler?: LambdaEntry;
  dashboardHandler?: LambdaEntry;
  dashboardSiteDir?: string;
  dashboardSiteSourceDir?: string;
  dashboardSiteBuildScript?: string;
}

export interface BuildAppOptions {
  multiTenant?: boolean;
  /** Optional AWS environment (account/region) for all stacks created by `buildApp`. */
  env?: Environment;
  /**
   * Enable CDK cross-region stack references on all stacks. Automatically enabled on
   * `DashboardStack` when `dashboardDomain` is set unless explicitly `false`.
   */
  crossRegionReferences?: boolean;
  /** Optional custom domain + us-east-1 ACM certificate for CloudFront on DashboardStack. */
  dashboardDomain?: {
    domainNames: readonly string[];
    certificate: ICertificate;
  };
  /** Optional overrides for workspace paths, prebuilt Lambda handlers, and dashboard site assets. */
  assets?: LgtmooseAssetOverrides;
}

export interface LgtmooseStacks {
  app: App;
  meta: MetaStack;
  network: NetworkStack;
  data: DataStack;
  api: ApiStack;
  proxy: ProxyStack;
  workflow: WorkflowStack;
  /** Undefined with `dashboard: false`. */
  dashboard: DashboardStack | undefined;
  /** Undefined unless `coworker.enabled`. */
  coworker: CoworkerStack | undefined;
}

function resolveEnv(config: DeployConfig, override?: Environment): Environment {
  if (override === undefined) {
    return {
      region: config.region,
      ...(process.env.CDK_DEFAULT_ACCOUNT ? { account: process.env.CDK_DEFAULT_ACCOUNT } : {}),
    };
  }
  return {
    region: override.region ?? config.region,
    ...(override.account === undefined ? {} : { account: override.account }),
  };
}

/**
 * Builds the LGTMoose CDK app from a validated config.
 */
export function buildApp(
  config: DeployConfig,
  app: App = new App(),
  options: BuildAppOptions = {},
): LgtmooseStacks {
  if (config.profile === "cloud") {
    for (const provider of config.providers) {
      const refusal = cloudAuthRefusal(provider);
      if (refusal !== undefined) {
        throw new Error(`Invalid cloud profile provider "${provider.id}": ${refusal}`);
      }
    }
    if (config.personalCredentials.claude || config.access !== undefined) {
      throw new Error(
        "Invalid cloud profile config: personalCredentials and access are disallowed",
      );
    }
  }
  const multiTenant = options.multiTenant === true || config.profile === "cloud";
  const assets = options.assets;
  Tags.of(app).add("project", "lgtmoose");
  const env = resolveEnv(config, options.env);
  const crossRegion = options.crossRegionReferences === true;
  const crossRegionProp = crossRegion ? { crossRegionReferences: true } : {};
  const dashboardCrossRegion =
    options.crossRegionReferences ?? options.dashboardDomain !== undefined;
  const dashboardCrossRegionProp = dashboardCrossRegion ? { crossRegionReferences: true } : {};

  // Any personal provider, the deprecated personal Claude one too (NIC-1230).
  const personal = personalProviders(config).length > 0;
  // Verify runs (NIC-1319, NIC-1321): undefined while they're off, and then nothing of them is
  // deployed. On, the runner gets its own groups, and its own proxy when there are hosts.
  const verifyRuns = verifyRunsPolicy(config);
  const verifyEgress = verifyRuns !== undefined && verifyRuns.hosts.length > 0;
  const meta = new MetaStack(app, STACK_NAMES.meta, {
    env,
    ...crossRegionProp,
    version: LGTMOOSE_VERSION,
    alarms: config.alarms,
  });
  const network = new NetworkStack(app, STACK_NAMES.network, {
    env,
    ...crossRegionProp,
    profile: config.profile,
    kmsEndpoint: personal || multiTenant,
    ...(verifyRuns === undefined ? {} : { verifyRuns: { egress: verifyEgress } }),
  });
  const data = new DataStack(app, STACK_NAMES.data, {
    env,
    ...crossRegionProp,
    profile: config.profile,
    // Personal providers have no deployment secret: each person stores their own.
    providers: sharedProviders(config),
    vpc: network.vpc,
    controlSecurityGroup: network.controlSecurityGroup,
    allowDatabaseDeletion: isTrue(app.node.tryGetContext(ALLOW_DATABASE_DELETION)),
    purge: isTrue(app.node.tryGetContext(PURGE_DATA)),
    ...(multiTenant ? { multiTenant: true } : {}),
    ...(config.logRetentionDays === undefined ? {} : { logRetentionDays: config.logRetentionDays }),
    ...(assets?.migrationsDir === undefined ? {} : { migrationsDir: assets.migrationsDir }),
    ...(assets?.migrateHandler === undefined ? {} : { migrateHandler: assets.migrateHandler }),
  });

  const api = new ApiStack(app, STACK_NAMES.api, {
    env,
    ...crossRegionProp,
    version: LGTMOOSE_VERSION,
    allowedOrgs: config.allowedOrgs,
    autoReviewBots: config.autoReviewBots,
    ...(multiTenant ? { multiTenant: true } : {}),
    ...(config.logRetentionDays === undefined
      ? {}
      : { logRetention: resolveLogRetention(config.logRetentionDays, RetentionDays.ONE_MONTH) }),
    ...(assets?.gatewayHandler === undefined ? {} : { gatewayHandler: assets.gatewayHandler }),
  });
  // Code that may read the database deploys after the Data stack, so migrations finish first.
  api.addDependency(data);

  const proxy = new ProxyStack(app, STACK_NAMES.proxy, {
    env,
    ...crossRegionProp,
    profile: config.profile,
    vpc: network.vpc,
    proxySecurityGroup: network.proxySecurityGroup,
    allowedHosts: egressAllowlist(config),
    images: config.images,
    ...(config.logRetentionDays === undefined
      ? {}
      : { logRetention: resolveLogRetention(config.logRetentionDays, RetentionDays.ONE_MONTH) }),
    ...(assets?.proxyDir === undefined ? {} : { proxyDir: assets.proxyDir }),
    ...(verifyEgress && network.verifyProxySecurityGroup !== undefined
      ? {
          verify: {
            allowedHosts: verifyRuns.hosts,
            securityGroup: network.verifyProxySecurityGroup,
          },
        }
      : {}),
    // Verify setup tasks' proxy (NIC-1382): the package registries and verify.setupHosts.
    ...(config.verify !== undefined && network.verifySetupProxySecurityGroup !== undefined
      ? {
          verifySetup: {
            allowedHosts: verifySetupHosts(config.verify),
            securityGroup: network.verifySetupProxySecurityGroup,
          },
        }
      : {}),
  });

  // With only personal providers there's no shared chain: the reviewer's model is its first
  // personal provider's.
  const reviewer = roleProvider(config, "reviewer");
  if (reviewer === undefined) throw new Error("config has no provider");
  const sharedReviewer = providerChain(config, "reviewer")[0];
  const sharedVerifier = providerChain(config, "verifier")[0];
  const workflow = new WorkflowStack(app, STACK_NAMES.workflow, {
    env,
    ...crossRegionProp,
    profile: config.profile,
    providers: sharedProviders(config),
    ...(sharedReviewer === undefined ? {} : { reviewerProviderId: sharedReviewer.id }),
    ...(sharedVerifier === undefined ? {} : { verifierProviderId: sharedVerifier.id }),
    reviewerModel: reviewerModel(reviewer),
    maxConcurrency: config.maxConcurrency,
    batchStaggerSeconds: config.batchStaggerSeconds,
    shadow: config.shadow,
    vpc: network.vpc,
    controlSubnets: { subnetGroupName: "app" },
    controlSecurityGroup: network.controlSecurityGroup,
    sandboxSubnets: network.sandboxSubnets,
    sandboxSecurityGroup: network.sandboxSecurityGroup,
    proxyUrl: proxy.proxyUrl,
    artifactBucket: data.artifactBucket,
    ...(multiTenant ? { multiTenant: true } : {}),
    ...(config.logRetentionDays === undefined ? {} : { logRetentionDays: config.logRetentionDays }),
    ...(data.artifactEncryptionKey === undefined
      ? {}
      : { artifactEncryptionKey: data.artifactEncryptionKey }),
    databaseSecret: data.databaseSecret,
    databaseName: DATABASE_NAME,
    githubAppSecret: data.githubAppSecret,
    providerSecrets: data.providerSecrets,
    jobQueue: api.jobQueue,
    deadLetterQueue: api.deadLetterQueue,
    allowedOrgs: config.allowedOrgs,
    autoReviewBots: config.autoReviewBots,
    reconcileIntervalMinutes: config.reconcileIntervalMinutes,
    reconcileLookbackHours: config.reconcileLookbackHours,
    feedback: config.feedback,
    maxReplyJudgements: config.maxReplyJudgements,
    maxExplanations: config.maxExplanations,
    fullBeforeApproval: config.fullBeforeApproval,
    commandAliases: config.commandAliases,
    commandHint: config.commandHint,
    // Verify runs (NIC-1319): only when the deployment turned them on.
    ...verifyRunsProp(verifyRuns),
    ...(network.verifyRunnerSecurityGroup === undefined ||
    network.verifySetupSecurityGroup === undefined
      ? {}
      : {
          verifyRunner: {
            securityGroup: network.verifyRunnerSecurityGroup,
            setup: {
              securityGroup: network.verifySetupSecurityGroup,
              proxyUrl: VERIFY_SETUP_PROXY_URL,
            },
            // The base images' run task definitions (NIC-1358).
            images: config.verify?.images ?? [],
            ...(proxy.verifyProxyUrl === undefined ? {} : { proxyUrl: proxy.verifyProxyUrl }),
          },
        }),
    budgets: config.budgets,
    reviewDebounceSeconds: config.reviewDebounceSeconds,
    embeddings: config.learnings.embeddings,
    maxPendingLearnings: config.learnings.maxPendingPerAuthor,
    bootstrapMaxCostUsd: config.learnings.bootstrapMaxCostUsd,
    repeatThreshold: config.learnings.repeatThreshold,
    ...(config.tickets === undefined ? {} : { tickets: config.tickets }),
    allowUnverifiedGrokBuild:
      process.env[ALLOW_UNVERIFIED_GROK_BUILD_ENV] === "1" ||
      isTrue(app.node.tryGetContext(CDK_CONTEXT.allowUnverifiedGrokBuild)),
    images: config.images,
    chain: config,
    runtimeProviders: runtimeProvidersOf(config),
    dashboard: config.dashboard,
    ...(assets?.repoRoot === undefined ? {} : { repoRoot: assets.repoRoot }),
    ...(assets?.dispatchHandler === undefined ? {} : { dispatchHandler: assets.dispatchHandler }),
    ...(assets?.conversationHandler === undefined
      ? {}
      : { conversationHandler: assets.conversationHandler }),
    ...(assets?.reconcileHandler === undefined
      ? {}
      : { reconcileHandler: assets.reconcileHandler }),
    ...(assets?.queueRefreshHandler === undefined
      ? {}
      : { queueRefreshHandler: assets.queueRefreshHandler }),
    ...(assets?.learningsSyncHandler === undefined
      ? {}
      : { learningsSyncHandler: assets.learningsSyncHandler }),
    ...(assets?.credentialHealthHandler === undefined
      ? {}
      : { credentialHealthHandler: assets.credentialHealthHandler }),
    ...(assets?.presignHandler === undefined ? {} : { presignHandler: assets.presignHandler }),
    ...(assets?.brokerHandler === undefined ? {} : { brokerHandler: assets.brokerHandler }),
  });
  workflow.addDependency(data);
  // Sandbox tasks can only reach model APIs once the proxy runs.
  workflow.addDependency(proxy);

  let dashboard: DashboardStack | undefined;
  if (config.dashboard) {
    dashboard = new DashboardStack(app, STACK_NAMES.dashboard, {
      env,
      ...dashboardCrossRegionProp,
      vpc: network.vpc,
      apiSubnets: { subnetGroupName: "app" },
      apiSecurityGroup: network.controlSecurityGroup,
      databaseSecret: data.databaseSecret,
      databaseName: DATABASE_NAME,
      artifactBucket: data.artifactBucket,
      ...(multiTenant ? { multiTenant: true, jobQueue: api.jobQueue } : {}),
      ...(data.artifactEncryptionKey === undefined
        ? {}
        : { artifactEncryptionKey: data.artifactEncryptionKey }),
      allowedOrgs: config.allowedOrgs,
      budgets: config.budgets,
      runtimeFile: runtimeFileOf(config),
      ...(personal ? { personalProvidersEnv: chainConfigEnv(config) } : {}),
      // Verify environments from the dashboard (NIC-1875): only with verify runs on, and not
      // multi-tenant, where the dashboard refuses them.
      ...(verifyRuns === undefined || multiTenant ? {} : { verifyRepos: verifyRuns.repos }),
      logRetention: resolveLogRetention(
        config.logRetentionDays,
        config.profile === "lean" ? RetentionDays.ONE_WEEK : RetentionDays.ONE_MONTH,
      ),
      ...(options.dashboardDomain === undefined
        ? {}
        : {
            domainNames: options.dashboardDomain.domainNames,
            certificate: options.dashboardDomain.certificate,
          }),
      ...(assets?.dashboardHandler === undefined
        ? {}
        : { dashboardHandler: assets.dashboardHandler }),
      ...(assets?.dashboardSiteDir === undefined
        ? {}
        : { dashboardSiteDir: assets.dashboardSiteDir }),
      ...(assets?.dashboardSiteSourceDir === undefined
        ? {}
        : { dashboardSiteSourceDir: assets.dashboardSiteSourceDir }),
      ...(assets?.dashboardSiteBuildScript === undefined
        ? {}
        : { dashboardSiteBuildScript: assets.dashboardSiteBuildScript }),
    });
    // It reads the database, so it deploys after the migrations.
    dashboard.addDependency(data);
  }

  notifyAlarms(app, meta.alarmTopic);

  // The coworker (NIC-1490), built after the alarms are wired. With `alarms.email` the topic is
  // Meta's, and an action on it would import Meta's export: a coworker stack left deployed after
  // it's turned off would then stop `lgtmoose destroy`. So it takes nothing from another stack: its
  // alarms notify `alarms.topicArn` by its ARN, or its own topic for `alarms.email` (NIC-1663).
  const coworker = config.coworker.enabled
    ? new CoworkerStack(app, STACK_NAMES.coworker, {
        env,
        ...crossRegionProp,
        config: config.coworker,
        alarms: config.alarms,
        // The coworker's logs follow logRetentionDays like the reviewer's stacks (NIC-1809).
        logRetention: resolveLogRetention(
          config.logRetentionDays,
          config.profile === "lean" ? RetentionDays.ONE_WEEK : RetentionDays.ONE_MONTH,
        ),
        databaseLogRetention: resolveLogRetention(config.logRetentionDays, RetentionDays.ONE_WEEK),
        allowDatabaseDeletion: isTrue(app.node.tryGetContext(ALLOW_DATABASE_DELETION)),
        purge: isTrue(app.node.tryGetContext(PURGE_DATA)),
      })
    : undefined;
  // It deploys last, so when it fails, the reviewer is already deployed (NIC-2349). This only orders
  // the stacks: it adds no import.
  for (const stack of [api, workflow, dashboard]) {
    if (stack !== undefined) coworker?.addDependency(stack);
  }

  return { app, meta, network, data, api, proxy, workflow, dashboard, coworker };
}

/**
 * Every alarm in the app so far, in any stack, notifies `topic` when it goes into ALARM. Stacks
 * built after this call (the coworker's) are left out.
 */
function notifyAlarms(app: App, topic: ITopic | undefined): void {
  if (topic === undefined) return;
  const action = new SnsAction(topic);
  for (const construct of app.node.findAll()) {
    if (construct instanceof Alarm) construct.addAlarmAction(action);
  }
}

/**
 * The reviewer's model: the provider's standard tier, else the harness default (`sonnet` for
 * Claude Code and the Agent SDK) or, for other harnesses, their CLI's own default.
 */
export function reviewerModel(provider: ProviderConfig): string {
  return modelFor(provider, "standard") ?? "";
}
