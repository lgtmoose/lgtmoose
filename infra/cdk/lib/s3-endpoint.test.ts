import { Stack } from "aws-cdk-lib";
import { parseDeployConfig } from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { ecrLayerBucketObjects } from "./data-stack.js";
import { appWithoutBundling } from "./test-utils.js";

type Resource = { Type: string; Properties?: Record<string, unknown> };
type Statement = { Effect: string; Action: string | string[]; Resource: unknown };

/** Everything that may touch S3 from the VPC: personal and shared providers, verify runs, the dashboard. */
const config = parseDeployConfig({
  allowedOrgs: ["acme"],
  providers: [
    { id: "claude", harness: "claude-code", credentials: "personal", auth: ["oauth-token"] },
    { id: "bedrock", harness: "claude-code", auth: "bedrock" },
  ],
  access: { whenMissing: "notify" },
  verify: {
    enabled: true,
    repos: ["acme/app"],
    hosts: ["api.staging.example.com"],
    images: [
      { name: "node24", ref: `public.ecr.aws/docker/library/node@sha256:${"a".repeat(64)}` },
    ],
  },
  dashboard: true,
});

let stacks: ReturnType<typeof buildApp>;
type Template = { Resources: Record<string, Resource>; Outputs?: Record<string, unknown> };
let templates: Record<string, Record<string, Resource>>;
let outputs: Record<string, Record<string, unknown>>;

beforeAll(() => {
  stacks = buildApp(config, appWithoutBundling());
  const assembly = stacks.app.synth();
  const all = stacks.app.node.children.filter((child): child is Stack => child instanceof Stack);
  const synthesized = all.map(
    (stack) => [stack.stackName, assembly.getStackByName(stack.stackName).template] as const,
  ) as (readonly [string, Template])[];
  templates = Object.fromEntries(synthesized.map(([name, t]) => [name, t.Resources]));
  outputs = Object.fromEntries(synthesized.map(([name, t]) => [name, t.Outputs ?? {}]));
}, 300_000);

const ofType = (type: string) =>
  Object.entries(templates).flatMap(([stack, resources]) =>
    Object.entries(resources)
      .filter(([, resource]) => resource.Type === type)
      .map(([id, resource]) => ({ stack, id, resource })),
  );

const ARTIFACT_BUCKET_ARN = /^(Lgtmoose-Data:ExportsOutputFnGetAtt)?Artifacts[0-9A-F]{8}(Arn)?/;

/** The artifact bucket's ARN, in this stack or imported from the Data stack. */
function isArtifactBucketArn(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { "Fn::GetAtt": getAtt, "Fn::ImportValue": imported } = value as Record<string, unknown>;
  if (Array.isArray(getAtt)) {
    return getAtt[1] === "Arn" && /^Artifacts[0-9A-F]{8}$/.test(String(getAtt[0]));
  }
  return typeof imported === "string" && ARTIFACT_BUCKET_ARN.test(imported);
}

/** The artifact bucket, or a key pattern in it. */
function isArtifactBucket(resource: unknown): boolean {
  if (isArtifactBucketArn(resource)) return true;
  const join = (resource as { "Fn::Join"?: [string, unknown[]] } | null)?.["Fn::Join"];
  if (join === undefined || join[0] !== "") return false;
  const [arn, key, ...rest] = join[1];
  return rest.length === 0 && isArtifactBucketArn(arn) && String(key).startsWith("/");
}

/** Allow statements with an S3 action, by the role holding them. */
function s3Grants(): { stack: string; role: string; statement: Statement }[] {
  const grants: { stack: string; role: string; statement: Statement }[] = [];
  const add = (stack: string, role: string, statements: Statement[]) => {
    for (const statement of statements) {
      const actions = [statement.Action].flat();
      if (statement.Effect === "Allow" && actions.some((a) => a === "*" || a.startsWith("s3:"))) {
        grants.push({ stack, role, statement });
      }
    }
  };
  for (const { stack, id, resource } of ofType("AWS::IAM::Role")) {
    const policies = (resource.Properties?.Policies ?? []) as {
      PolicyDocument: { Statement: Statement[] };
    }[];
    for (const policy of policies) add(stack, id, policy.PolicyDocument.Statement);
  }
  for (const { stack, id, resource } of ofType("AWS::IAM::Policy")) {
    const roles = (resource.Properties?.Roles ?? []) as unknown[];
    const document = resource.Properties?.PolicyDocument as { Statement: Statement[] } | undefined;
    const statements = document?.Statement ?? [];
    for (const role of roles) {
      const ref = (role as { Ref?: unknown }).Ref;
      // A role it can't name counts as one in the VPC.
      add(stack, typeof ref === "string" ? ref : `${id}:unnamed role`, statements);
    }
  }
  return grants;
}

/**
 * Whether a role is only ever the execution role of Lambda functions outside the VPC: every
 * resource that names it, but the IAM ones, is a function with no VpcConfig that names it as its
 * `Role` and nowhere else, and no output exports it. A role named anywhere else, such as one whose
 * ARN a function is given to assume and presign with, counts as in the VPC.
 */
function outsideVpc(stack: string, role: string): boolean {
  const named = (value: unknown) => JSON.stringify(value ?? {}).includes(`"${role}"`);
  const users = Object.values(templates[stack] ?? {}).filter(
    (resource) => !resource.Type.startsWith("AWS::IAM::") && named(resource.Properties),
  );
  return (
    users.length > 0 &&
    !named(outputs[stack]) &&
    users.every((resource) => {
      if (resource.Type !== "AWS::Lambda::Function") return false;
      const { Role, VpcConfig, ...rest } = resource.Properties ?? {};
      return VpcConfig === undefined && !named(rest) && named(Role);
    })
  );
}

describe("the S3 gateway endpoint (NIC-1359)", () => {
  it("is the only one, and serves the sandbox and app subnets", () => {
    const endpoints = ofType("AWS::EC2::VPCEndpoint").filter(
      ({ resource }) => resource.Properties?.VpcEndpointType === "Gateway",
    );
    expect(endpoints.map(({ stack }) => stack)).toEqual(["Lgtmoose-Data"]);
    const [endpoint] = endpoints;
    expect(JSON.stringify(endpoint?.resource.Properties?.ServiceName)).toContain(".s3");
    const routeTables = ["sandbox", "app"].flatMap((subnetGroupName) =>
      stacks.network.vpc
        .selectSubnets({ subnetGroupName })
        .subnets.map((subnet) => subnet.routeTable.routeTableId),
    );
    expect(routeTables).toHaveLength(4);
    expect(endpoint?.resource.Properties?.RouteTableIds).toEqual(stacks.data.resolve(routeTables));
  });

  it("allows the artifact bucket and ECR's image layers, and no other bucket", () => {
    const [endpoint] = ofType("AWS::EC2::VPCEndpoint").filter(
      ({ resource }) => resource.Properties?.VpcEndpointType === "Gateway",
    );
    const bucket = stacks.data.resolve(stacks.data.artifactBucket.bucketArn);
    expect(endpoint?.resource.Properties?.PolicyDocument).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "ArtifactBucket",
          Effect: "Allow",
          Principal: "*",
          Action: "s3:*",
          Resource: [bucket, { "Fn::Join": ["", [bucket, "/*"]] }],
        },
        {
          Sid: "EcrImageLayers",
          Effect: "Allow",
          Principal: "*",
          Action: "s3:GetObject",
          Resource: stacks.data.resolve(ecrLayerBucketObjects(stacks.data)),
        },
      ],
    });
    expect(JSON.stringify(stacks.data.resolve(ecrLayerBucketObjects(stacks.data)))).toContain(
      `:s3:::prod-${config.region}-starport-layer-bucket/*`,
    );
  });

  it("allows every bucket a role in the VPC may use", () => {
    const grants = s3Grants();
    const elsewhere = grants.filter(({ statement }) =>
      [statement.Resource].flat().some((resource) => !isArtifactBucket(resource)),
    );
    // The artifact bucket's grants are checked, not none.
    expect(grants.length).toBeGreaterThan(elsewhere.length);
    for (const { stack, role } of elsewhere) {
      expect(outsideVpc(stack, role), `${stack}/${role}`).toBe(true);
    }
    // Only the dashboard's site upload, which runs outside the VPC, reaches another bucket.
    expect(new Set(elsewhere.map(({ stack, role }) => `${stack}/${role}`))).toEqual(
      new Set([expect.stringMatching(/^Lgtmoose-Dashboard\/CustomCDKBucketDeployment/)]),
    );
    // A managed policy could grant S3 too: a role in the VPC gets only Lambda's logging and
    // VPC ones (CDK writes their ARNs either way), and the templates define none of their own.
    const lambdaManaged = (["Basic", "VPCAccess"] as const).flatMap((kind) => {
      const name = `:iam::aws:policy/service-role/AWSLambda${kind}ExecutionRole`;
      return [
        JSON.stringify({ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, name]] }),
        JSON.stringify({ "Fn::Sub": `arn:\${AWS::Partition}${name}` }),
      ];
    });
    for (const { stack, id, resource } of ofType("AWS::IAM::Role")) {
      if (outsideVpc(stack, id)) continue;
      for (const arn of (resource.Properties?.ManagedPolicyArns ?? []) as unknown[]) {
        expect(lambdaManaged, `${stack}/${id}`).toContain(JSON.stringify(arn));
      }
    }
    expect(ofType("AWS::IAM::ManagedPolicy")).toEqual([]);
  });

  // A verify run's base image is pulled through the deployment's ECR pull-through cache
  // (`lgtmoose-verify/`), so its layers come from ECR's layer bucket too.
  it("allows the layers of every task's image: all come from the deployment's ECR", () => {
    const images = ofType("AWS::ECS::TaskDefinition").flatMap(({ resource }) =>
      ((resource.Properties?.ContainerDefinitions ?? []) as { Image: unknown }[]).map(
        (container) => container.Image,
      ),
    );
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) {
      expect(JSON.stringify(image)).toMatch(
        /\.dkr\.ecr\..*\/(cdk-[a-z0-9]+-container-assets-|lgtmoose-verify\/)/,
      );
    }
  });
});
