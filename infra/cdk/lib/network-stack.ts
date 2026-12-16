import { CfnOutput, Stack, type StackProps } from "aws-cdk-lib";
import {
  AmazonLinuxCpuType,
  InstanceClass,
  InstanceSize,
  InstanceType,
  InterfaceVpcEndpointAwsService,
  MachineImage,
  NatProvider,
  NatTrafficDirection,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  UserData,
  Vpc,
  type ISecurityGroup,
  type SubnetSelection,
} from "aws-cdk-lib/aws-ec2";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import type { Profile } from "@lgtmoose/config";

export type { Profile };

export interface NetworkStackProps extends StackProps {
  profile: Profile;
  /**
   * A KMS interface endpoint in the sandbox subnets, for PR authors' own credentials (any
   * personal provider, NIC-1230): their sandboxes decrypt their handoffs with KMS.
   */
  kmsEndpoint?: boolean;
  /**
   * Verify runs (NIC-1321): the runner's own security group, and with `egress`, the verify
   * egress proxy's. Left out: neither exists.
   */
  verifyRuns?: { egress: boolean };
}

/** Port the egress proxy (NIC-813) listens on. */
export const PROXY_PORT = 3128;

/**
 * Boot script for the lean NAT instance. It has to finish for anything in an app subnet to
 * reach SQS, GitHub or a model API: those have no VPC endpoint, so they go out through here.
 */
function leanNatUserData(): UserData {
  const userData = UserData.forLinux();
  userData.addCommands(
    "set -euo pipefail",
    // The root volume is XFS, where a fallocate'd file has holes and cannot be swap.
    "dd if=/dev/zero of=/swapfile bs=1M count=512",
    "chmod 600 /swapfile",
    "mkswap /swapfile",
    "swapon /swapfile",
    // cloud-init also runs dnf, and that can delete this install's cache mid-transaction.
    "installed=0",
    "for attempt in 1 2 3 4 5; do",
    "  if yum install iptables-services -y; then installed=1; break; fi",
    "  sleep 5",
    "done",
    'test "$installed" = 1',
    'echo "net.ipv4.ip_forward=1" > /etc/sysctl.d/custom-ip-forwarding.conf',
    "sysctl -p /etc/sysctl.d/custom-ip-forwarding.conf",
    // `ip` is on the AMI. `route` is not, and an empty interface makes this rule a no-op.
    "nic=$(/sbin/ip -4 route show default | awk '{print $5; exit}')",
    'test -n "$nic"',
    '/sbin/iptables -t nat -A POSTROUTING -o "$nic" -j MASQUERADE',
    "/sbin/iptables -P FORWARD ACCEPT",
    "/sbin/iptables -F FORWARD",
    // `service iptables save` is not a supported action on Amazon Linux 2023, so it would not
    // persist the rules. The rules are already in the kernel; enabling the service loads this
    // file on the next boot. Restarting it here would flush them first.
    "/sbin/iptables-save > /etc/sysconfig/iptables",
    "systemctl enable iptables",
    "systemctl start iptables",
  );
  return userData;
}

export const POSTGRES_PORT = 5432;

/** AWS services sandbox tasks reach through interface endpoints instead of the internet. */
const SANDBOX_INTERFACE_ENDPOINTS = {
  EcrApi: InterfaceVpcEndpointAwsService.ECR,
  EcrDocker: InterfaceVpcEndpointAwsService.ECR_DOCKER,
  SecretsManager: InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
  Logs: InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
};

/**
 * VPC and security groups for LGTMoose.
 *
 * Subnets:
 * - public: NAT (instance or gateways)
 * - app (private, with egress): control tasks, Lambdas, the egress proxy, the database
 * - sandbox (isolated, no route to the internet): sandbox tasks. They reach model APIs only
 *   through the proxy, and AWS services only through VPC endpoints.
 *
 * All profiles span two AZs, because an RDS subnet group needs two.
 * - lean: one NAT instance (t4g.micro); sandbox subnet and interface endpoints in one AZ
 * - standard / cloud: a NAT gateway, sandbox subnet and interface endpoints in each AZ
 */
export class NetworkStack extends Stack {
  readonly vpc: Vpc;
  /** Control tasks and Lambdas. They hold GitHub credentials and may send HTTPS anywhere. */
  readonly controlSecurityGroup: ISecurityGroup;
  /** Sandbox tasks. Outbound only to the proxy, the interface endpoints and S3. */
  readonly sandboxSecurityGroup: ISecurityGroup;
  /** The egress proxy. Accepts sandbox tasks on PROXY_PORT and sends HTTPS out. */
  readonly proxySecurityGroup: ISecurityGroup;
  /** Where sandbox tasks run. */
  readonly sandboxSubnets: SubnetSelection;
  /**
   * Verify runner tasks (NIC-1321), apart from the sandbox tasks. Outbound only to the verify
   * proxy, the interface endpoints and S3. Only with `verifyRuns`.
   */
  readonly verifyRunnerSecurityGroup: ISecurityGroup | undefined;
  /**
   * The verify egress proxy. Accepts verify runner tasks on PROXY_PORT and sends HTTPS out. Only
   * with `verifyRuns.egress`.
   */
  readonly verifyProxySecurityGroup: ISecurityGroup | undefined;
  /**
   * Verify setup tasks (NIC-1382), apart from the runner. Outbound only to the setup proxy, the
   * interface endpoints and S3. Only with `verifyRuns`.
   */
  readonly verifySetupSecurityGroup: ISecurityGroup | undefined;
  /**
   * The verify setup proxy. Accepts setup tasks on PROXY_PORT and sends HTTPS out. Only with
   * `verifyRuns`.
   */
  readonly verifySetupProxySecurityGroup: ISecurityGroup | undefined;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const lean = props.profile === "lean";

    const natInstance = lean
      ? NatProvider.instanceV2({
          // nano has 512 MiB, and the boot install of iptables is killed there. micro has 1 GiB;
          // the swap below covers dnf while cloud-init is also running. The default user data is
          // replaced because Amazon Linux 2023 has no `route` command, so that script never
          // adds the masquerade rule and private-subnet traffic is dropped.
          instanceType: InstanceType.of(InstanceClass.T4G, InstanceSize.MICRO),
          machineImage: MachineImage.latestAmazonLinux2023({ cpuType: AmazonLinuxCpuType.ARM_64 }),
          defaultAllowedTraffic: NatTrafficDirection.OUTBOUND_ONLY,
          userData: leanNatUserData(),
        })
      : undefined;

    const vpc = new Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: lean ? 1 : 2,
      natGatewayProvider: natInstance ?? NatProvider.gateway(),
      subnetConfiguration: [
        { name: "public", subnetType: SubnetType.PUBLIC, cidrMask: 24 },
        { name: "app", subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: "sandbox", subnetType: SubnetType.PRIVATE_ISOLATED, cidrMask: 22 },
      ],
    });
    this.vpc = vpc;

    // The NAT instance accepts traffic from inside the VPC only, never from the internet.
    natInstance?.connections.allowFrom(Peer.ipv4(vpc.vpcCidrBlock), Port.allTraffic());

    this.controlSecurityGroup = this.securityGroup("ControlSg", "control tasks and Lambdas");
    this.controlSecurityGroup.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "HTTPS to GitHub and AWS",
    );
    // Declared here rather than in the Data stack, so the rule doesn't create a cross-stack cycle.
    this.controlSecurityGroup.addEgressRule(
      Peer.ipv4(vpc.vpcCidrBlock),
      Port.tcp(POSTGRES_PORT),
      "Postgres inside the VPC",
    );

    this.proxySecurityGroup = this.securityGroup("ProxySg", "egress proxy");
    this.proxySecurityGroup.addEgressRule(Peer.anyIpv4(), Port.tcp(443), "HTTPS to model APIs");

    this.sandboxSecurityGroup = this.securityGroup("SandboxSg", "sandbox tasks");
    this.sandboxSecurityGroup.connections.allowTo(
      this.proxySecurityGroup,
      Port.tcp(PROXY_PORT),
      "Model APIs through the egress proxy",
    );

    const firstAz = vpc.availabilityZones[0];
    this.sandboxSubnets =
      lean && firstAz !== undefined
        ? { subnetGroupName: "sandbox", availabilityZones: [firstAz] }
        : { subnetGroupName: "sandbox" };

    const endpointSecurityGroup = this.securityGroup("EndpointSg", "VPC interface endpoints");
    // Private DNS sends every call to these services from anywhere in the VPC to the endpoints,
    // so control Lambdas, the proxy and the dashboard API must reach them too, not only sandboxes.
    endpointSecurityGroup.addIngressRule(
      Peer.ipv4(vpc.vpcCidrBlock),
      Port.tcp(443),
      "AWS services from inside the VPC",
    );
    this.sandboxSecurityGroup.connections.allowTo(
      endpointSecurityGroup,
      Port.tcp(443),
      "AWS services through VPC endpoints",
    );
    const endpoints: Record<string, InterfaceVpcEndpointAwsService> = {
      ...SANDBOX_INTERFACE_ENDPOINTS,
      ...(props.kmsEndpoint === true ? { Kms: InterfaceVpcEndpointAwsService.KMS } : {}),
    };
    for (const [name, service] of Object.entries(endpoints)) {
      vpc.addInterfaceEndpoint(`${name}Endpoint`, {
        service,
        subnets: this.sandboxSubnets,
        securityGroups: [endpointSecurityGroup],
        privateDnsEnabled: true,
        open: false,
      });
    }

    // ECR image layers and the S3 batch files go through the free gateway endpoint. The Data
    // stack creates it, beside the artifact bucket its policy names (NIC-1359).
    const s3PrefixList = Peer.prefixList(this.s3PrefixListId());
    this.sandboxSecurityGroup.addEgressRule(
      s3PrefixList,
      Port.tcp(443),
      "S3 through the gateway endpoint",
    );

    // Verify runs (NIC-1321) run a pull request's own code, so they get groups of their own:
    // nothing a sandbox may reach is open to them, the review proxy included.
    if (props.verifyRuns === undefined) {
      this.verifyRunnerSecurityGroup = undefined;
      this.verifyProxySecurityGroup = undefined;
      this.verifySetupSecurityGroup = undefined;
      this.verifySetupProxySecurityGroup = undefined;
    } else {
      const runner = this.securityGroup("VerifyRunnerSg", "verify runner tasks");
      // The endpoints already accept the whole VPC, so the runner's group needs only its own rule.
      runner.addEgressRule(
        endpointSecurityGroup,
        Port.tcp(443),
        "Image pulls and logs through VPC endpoints",
      );
      runner.addEgressRule(s3PrefixList, Port.tcp(443), "S3 through the gateway endpoint");
      this.verifyRunnerSecurityGroup = runner;
      if (props.verifyRuns.egress) {
        const proxy = this.securityGroup("VerifyProxySg", "verify egress proxy");
        proxy.addEgressRule(Peer.anyIpv4(), Port.tcp(443), "HTTPS to verify.hosts");
        runner.connections.allowTo(
          proxy,
          Port.tcp(PROXY_PORT),
          "verify.hosts through the verify egress proxy",
        );
        this.verifyProxySecurityGroup = proxy;
      } else {
        this.verifyProxySecurityGroup = undefined;
      }
      // Setup tasks (NIC-1382) get the package registries, so groups of their own again: they
      // reach neither the runner's proxy nor the review proxy, and the runner not theirs.
      const setup = this.securityGroup("VerifySetupSg", "verify setup tasks");
      setup.addEgressRule(
        endpointSecurityGroup,
        Port.tcp(443),
        "Image pulls and logs through VPC endpoints",
      );
      setup.addEgressRule(s3PrefixList, Port.tcp(443), "S3 through the gateway endpoint");
      const setupProxy = this.securityGroup("VerifySetupProxySg", "verify setup proxy");
      setupProxy.addEgressRule(Peer.anyIpv4(), Port.tcp(443), "HTTPS to the package registries");
      setup.connections.allowTo(
        setupProxy,
        Port.tcp(PROXY_PORT),
        "Package registries through the verify setup proxy",
      );
      this.verifySetupSecurityGroup = setup;
      this.verifySetupProxySecurityGroup = setupProxy;
    }

    new CfnOutput(this, "VpcId", { value: vpc.vpcId });
    new CfnOutput(this, "SandboxSecurityGroupId", {
      value: this.sandboxSecurityGroup.securityGroupId,
    });
  }

  private securityGroup(id: string, purpose: string): SecurityGroup {
    return new SecurityGroup(this, id, {
      vpc: this.vpc,
      description: `LGTMoose ${purpose}`,
      allowAllOutbound: false,
    });
  }

  /**
   * The AWS-managed S3 prefix list for this region. CloudFormation has no intrinsic for it, so a
   * small custom resource looks it up at deploy time and synth needs no AWS credentials.
   */
  private s3PrefixListId(): string {
    const lookup = new AwsCustomResource(this, "S3PrefixListLookup", {
      onUpdate: {
        service: "EC2",
        action: "describeManagedPrefixLists",
        parameters: {
          Filters: [{ Name: "prefix-list-name", Values: [`com.amazonaws.${this.region}.s3`] }],
        },
        physicalResourceId: PhysicalResourceId.of("s3-prefix-list"),
        outputPaths: ["PrefixLists.0.PrefixListId"],
      },
      policy: AwsCustomResourcePolicy.fromSdkCalls({
        resources: AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
      installLatestAwsSdk: false,
    });
    return lookup.getResponseField("PrefixLists.0.PrefixListId");
  }
}
