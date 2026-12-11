import { Match, Template } from "aws-cdk-lib/assertions";
import { STACK_NAMES, parseDeployConfig } from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp, type LgtmooseStacks } from "./app.js";
import { EXAMPLE_CONFIG } from "./load-config.js";
import { appWithoutBundling } from "./test-utils.js";

function build(coworker: { enabled: boolean } | undefined): LgtmooseStacks {
  const config = parseDeployConfig({
    ...EXAMPLE_CONFIG,
    alarms: { email: "alarms@example.com" },
    ...(coworker === undefined ? {} : { coworker }),
  });
  return buildApp(config, appWithoutBundling());
}

/** Every stack's template by stack name. */
function templates(stacks: LgtmooseStacks): Map<string, unknown> {
  const assembly = stacks.app.synth();
  return new Map(assembly.stacks.map((stack) => [stack.stackName, stack.template]));
}

describe("the coworker stack", () => {
  let off: Map<string, unknown>;
  let on: LgtmooseStacks;
  let onTemplates: Map<string, unknown>;

  // Two full synths, shared by every test.
  beforeAll(() => {
    off = templates(build(undefined));
    on = build({ enabled: true });
    onTemplates = templates(on);
  }, 120_000);

  it("is off by default", () => {
    expect(off.has(STACK_NAMES.coworker)).toBe(false);
    expect(parseDeployConfig(EXAMPLE_CONFIG).coworker).toEqual({ enabled: false });
  });

  it("changes none of the reviewer's stacks when it's on", () => {
    expect([...onTemplates.keys()].sort()).toEqual([...off.keys(), STACK_NAMES.coworker].sort());
    for (const [name, template] of off) {
      expect(onTemplates.get(name), name).toEqual(template);
    }
  });

  it("takes nothing from another stack, so one left deployed blocks no other", () => {
    expect(on.coworker?.dependencies).toHaveLength(0);
    expect(JSON.stringify(onTemplates.get(STACK_NAMES.coworker))).not.toContain("Fn::ImportValue");
  });

  it("runs the worker from an encrypted queue with a dead-letter queue and alarm", () => {
    const template = Template.fromStack(on.coworker!);
    template.resourceCountIs("AWS::SQS::Queue", 2);
    template.hasResourceProperties("AWS::SQS::Queue", {
      SqsManagedSseEnabled: true,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 3 }),
    });
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs24.x",
      Architectures: ["arm64"],
    });
    template.resourceCountIs("AWS::SecretsManager::Secret", 1);
    // Its alarm notifies nothing: the alarm topic is Meta's (app.ts).
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmActions: Match.absent(),
    });
  });
});
