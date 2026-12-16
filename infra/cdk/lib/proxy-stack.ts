import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import type { ISecurityGroup, IVpc } from "aws-cdk-lib/aws-ec2";
import { SubnetType } from "aws-cdk-lib/aws-ec2";
import {
  Cluster,
  CpuArchitecture,
  FargateService,
  FargateTaskDefinition,
  LogDrivers,
  OperatingSystemFamily,
} from "aws-cdk-lib/aws-ecs";
import { FilterPattern, LogGroup, MetricFilter, RetentionDays } from "aws-cdk-lib/aws-logs";
import { DnsRecordType, PrivateDnsNamespace } from "aws-cdk-lib/aws-servicediscovery";
import { Construct } from "constructs";
import { STACK_OUTPUTS, type DeployConfig } from "@lgtmoose/config";
import { taskImage } from "./images.js";
import { PROXY_PORT, type Profile } from "./network-stack.js";

const PROXY_DIR = fileURLToPath(new URL("../../../apps/egress-proxy/", import.meta.url));

/** The private DNS namespace for LGTMoose services inside the VPC. */
export const SERVICE_NAMESPACE = "lgtmoose.internal";
/** The proxy's name in that namespace. */
export const PROXY_SERVICE_NAME = "egress-proxy";
/** What sandbox tasks set HTTPS_PROXY (and https_proxy) to. */
export const PROXY_URL = `http://${PROXY_SERVICE_NAME}.${SERVICE_NAMESPACE}:${PROXY_PORT}`;
/** The verify egress proxy's name in that namespace (NIC-1321). */
export const VERIFY_PROXY_SERVICE_NAME = "verify-egress-proxy";
/** What verify runner tasks set HTTPS_PROXY to. */
export const VERIFY_PROXY_URL = `http://${VERIFY_PROXY_SERVICE_NAME}.${SERVICE_NAMESPACE}:${PROXY_PORT}`;
/** The verify setup proxy's name in that namespace (NIC-1382). */
export const VERIFY_SETUP_PROXY_SERVICE_NAME = "verify-setup-proxy";
/** What verify setup tasks' package managers set their proxy to. */
export const VERIFY_SETUP_PROXY_HOST = `${VERIFY_SETUP_PROXY_SERVICE_NAME}.${SERVICE_NAMESPACE}`;
export const VERIFY_SETUP_PROXY_URL = `http://${VERIFY_SETUP_PROXY_HOST}:${PROXY_PORT}`;

export interface ProxyStackProps extends StackProps {
  profile: Profile;
  vpc: IVpc;
  /** The network stack's proxy group: sandbox tasks may connect to it on PROXY_PORT. */
  proxySecurityGroup: ISecurityGroup;
  /** Exact hostnames the proxy lets through (see `egressAllowlist` in @lgtmoose/config). */
  allowedHosts: readonly string[];
  /** Where the proxy image comes from (`images` in the deploy config). */
  images?: DeployConfig["images"];
  /**
   * Verify runs' own proxy (NIC-1321): `verify.hosts` only, for the network's verify proxy group.
   * Left out (verify runs off, or no hosts): no verify proxy.
   */
  verify?: { allowedHosts: readonly string[]; securityGroup: ISecurityGroup };
  /**
   * Verify setup tasks' own proxy (NIC-1382): the package registries and `verify.setupHosts`
   * only, for the network's setup proxy group. Left out (verify runs off): no setup proxy.
   */
  verifySetup?: { allowedHosts: readonly string[]; securityGroup: ISecurityGroup };
  /** Override the egress-proxy Docker build context directory (defaults to `apps/egress-proxy/`). */
  proxyDir?: string;
  /** CloudWatch Logs retention for the proxy log groups (`RetentionDays.ONE_MONTH` by default). */
  logRetention?: RetentionDays;
}

/** Sorted, deduplicated exact hostnames, or an error: the proxy has no wildcards. */
function exactHosts(allowedHosts: readonly string[]): string[] {
  const hosts = [...new Set(allowedHosts)].sort();
  if (hosts.length === 0) throw new Error("ProxyStack needs at least one allowed host");
  for (const host of hosts) {
    if (!/^[a-z0-9.-]+$/.test(host) || host.includes("..")) {
      throw new Error(`Not an exact hostname for the egress allowlist: ${JSON.stringify(host)}`);
    }
  }
  return hosts;
}

/**
 * The egress proxy: a small Fargate service in the app subnets that sandbox tasks must use to
 * reach the internet. It allows `CONNECT host:443` for the allowlisted model APIs only, and logs
 * every refusal. Sandbox tasks find it at `PROXY_URL` through a Cloud Map private DNS name.
 *
 * lean runs one task; standard and cloud run two, in different AZs. With verify runs and
 * `verify.hosts`, a second service, the verify egress proxy, allows those hosts only, at
 * `VERIFY_PROXY_URL`. With verify runs, a third, the verify setup proxy, allows the package
 * registries and `verify.setupHosts` only, at `VERIFY_SETUP_PROXY_URL`.
 */
export class ProxyStack extends Stack {
  /** Set sandbox tasks' HTTPS_PROXY to this. */
  readonly proxyUrl = PROXY_URL;
  readonly namespace: PrivateDnsNamespace;
  readonly service: FargateService;
  readonly logGroup: LogGroup;
  /** The verify egress proxy (NIC-1321), when there is one. */
  readonly verifyService: FargateService | undefined;
  /** Set verify runner tasks' HTTPS_PROXY to this, when there's a verify proxy. */
  readonly verifyProxyUrl: string | undefined;
  /** The verify setup proxy (NIC-1382), when verify runs are on. */
  readonly verifySetupService: FargateService | undefined;

  constructor(scope: Construct, id: string, props: ProxyStackProps) {
    super(scope, id, props);
    const hosts = exactHosts(props.allowedHosts);
    const proxyDir = props.proxyDir ?? PROXY_DIR;
    const logRetention = props.logRetention ?? RetentionDays.ONE_MONTH;

    const cluster = new Cluster(this, "Cluster", { vpc: props.vpc });
    this.namespace = new PrivateDnsNamespace(this, "Namespace", {
      name: SERVICE_NAMESPACE,
      vpc: props.vpc,
      description: "LGTMoose services inside the VPC",
    });

    const review = this.proxyService(this, {
      cluster,
      allowedHosts: hosts,
      securityGroup: props.proxySecurityGroup,
      serviceName: PROXY_SERVICE_NAME,
      metricName: "EgressBlocked",
      // lean runs one task; standard and cloud run two, in different AZs.
      desiredCount: props.profile === "lean" ? 1 : 2,
      images: props.images,
      proxyDir,
      logRetention,
    });
    this.logGroup = review.logGroup;
    this.service = review.service;

    // Verify runs (NIC-1321): a proxy of their own, for verify.hosts only. It shares nothing with
    // the review proxy but the image: not its allowlist, its security group or its name.
    if (props.verify === undefined) {
      this.verifyService = undefined;
      this.verifyProxyUrl = undefined;
    } else {
      this.verifyService = this.proxyService(new Construct(this, "Verify"), {
        cluster,
        allowedHosts: exactHosts(props.verify.allowedHosts),
        securityGroup: props.verify.securityGroup,
        serviceName: VERIFY_PROXY_SERVICE_NAME,
        metricName: "VerifyEgressBlocked",
        // Verify runs are rare and advisory: one task in either profile.
        desiredCount: 1,
        images: props.images,
        proxyDir,
        logRetention,
      }).service;
      this.verifyProxyUrl = VERIFY_PROXY_URL;
      new CfnOutput(this, STACK_OUTPUTS.proxy.verifyProxyUrl, { value: VERIFY_PROXY_URL });
    }

    // Verify setup tasks (NIC-1382): the package registries only. It shares nothing with the
    // other two but the image.
    if (props.verifySetup === undefined) {
      this.verifySetupService = undefined;
    } else {
      this.verifySetupService = this.proxyService(new Construct(this, "VerifySetup"), {
        cluster,
        allowedHosts: exactHosts(props.verifySetup.allowedHosts),
        securityGroup: props.verifySetup.securityGroup,
        serviceName: VERIFY_SETUP_PROXY_SERVICE_NAME,
        metricName: "VerifySetupEgressBlocked",
        desiredCount: 1,
        images: props.images,
        proxyDir,
        logRetention,
      }).service;
      new CfnOutput(this, STACK_OUTPUTS.proxy.verifySetupProxyUrl, {
        value: VERIFY_SETUP_PROXY_URL,
      });
    }

    new CfnOutput(this, STACK_OUTPUTS.proxy.proxyUrl, { value: PROXY_URL });
  }

  /**
   * One proxy service in `scope`: its task, log group, refusal metric and Cloud Map name. The
   * review proxy's scope is the stack itself, so its logical IDs are as they were.
   */
  private proxyService(
    scope: Construct,
    options: {
      cluster: Cluster;
      allowedHosts: readonly string[];
      securityGroup: ISecurityGroup;
      serviceName: string;
      metricName: string;
      desiredCount: number;
      images: DeployConfig["images"] | undefined;
      proxyDir: string;
      logRetention: RetentionDays;
    },
  ): { logGroup: LogGroup; service: FargateService } {
    const logGroup = new LogGroup(scope, "Logs", { retention: options.logRetention });
    // Refusals as a metric, so a task that keeps trying to reach somewhere else stands out.
    new MetricFilter(scope, "BlockedRequests", {
      logGroup,
      metricNamespace: "LGTMoose",
      metricName: options.metricName,
      filterPattern: FilterPattern.stringValue("$.event", "=", "blocked"),
      metricValue: "1",
    });

    const task = new FargateTaskDefinition(scope, "Task", {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
    });
    task.addContainer("Proxy", {
      image: taskImage(options.images ?? { source: "build" }, "egressProxy", {
        directory: options.proxyDir,
      }),
      environment: { ALLOWED_HOSTS: options.allowedHosts.join(","), PORT: String(PROXY_PORT) },
      portMappings: [{ containerPort: PROXY_PORT }],
      readonlyRootFilesystem: true,
      user: "node",
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: "egress-proxy" }),
      healthCheck: {
        command: [
          "CMD",
          "node",
          "-e",
          `fetch("http://127.0.0.1:${PROXY_PORT}/healthz").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`,
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(10),
      },
    });

    const service = new FargateService(scope, "Service", {
      cluster: options.cluster,
      taskDefinition: task,
      desiredCount: options.desiredCount,
      vpcSubnets: { subnetType: SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [options.securityGroup],
      assignPublicIp: false,
      circuitBreaker: { rollback: true },
      // Keep the old task until the new one is healthy, so sandbox runs keep their way out.
      minHealthyPercent: 100,
      cloudMapOptions: {
        cloudMapNamespace: this.namespace,
        name: options.serviceName,
        dnsRecordType: DnsRecordType.A,
        dnsTtl: Duration.seconds(10),
        containerPort: PROXY_PORT,
      },
    });
    return { logGroup, service };
  }
}
