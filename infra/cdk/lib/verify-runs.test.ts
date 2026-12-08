import type { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { VERIFY_RUNS_ENV, parseDeployConfig, type DeployConfigInput } from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { appWithoutBundling } from "./test-utils.js";

/**
 * Verify runs (NIC-1319) in the stacks. Off, the default, the conversation Lambda has no policy.
 * On, it's the only change: the Lambda learns which repositories may ask, and no role anywhere
 * can read a verify environment. The runner's own access is NIC-1321's.
 */

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>;

const base = {
  allowedOrgs: ["acme"],
  providers: [{ id: "claude", harness: "claude-code", auth: "oauth-token" }],
} satisfies DeployConfigInput;

function synth(input: DeployConfigInput): Record<string, Resources> {
  const stacks = buildApp(parseDeployConfig(input), appWithoutBundling());
  return Object.fromEntries(
    Object.entries(stacks).flatMap(([name, stack]) =>
      stack === undefined || name === "app"
        ? []
        : [[name, Template.fromStack(stack as Stack).toJSON().Resources as Resources]],
    ),
  );
}

let off: Record<string, Resources>;
let on: Record<string, Resources>;

beforeAll(() => {
  off = synth(base);
  on = synth({
    ...base,
    verify: { enabled: true, repos: ["acme/web"], hosts: ["api.staging.example.com"] },
  });
}, 300_000);

function conversationEnv(stacks: Record<string, Resources>): Record<string, unknown> {
  const fn = Object.values(stacks.workflow ?? {}).find(
    (resource) =>
      resource.Type === "AWS::Lambda::Function" &&
      resource.Properties.Description === "Handles @lgtmoose commands in pull request comments.",
  );
  if (fn === undefined) throw new Error("no conversation Lambda");
  return (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
}

/** Every template as JSON, with asset hashes and the like left as they are. */
const text = (stacks: Record<string, Resources>) => JSON.stringify(stacks);

describe("verify runs in the stacks", () => {
  it("off: the conversation Lambda has no policy", () => {
    // enabled: false gives no policy (packages/config), which is all the stacks read.
    expect(conversationEnv(off)).not.toHaveProperty(VERIFY_RUNS_ENV);
  });

  it("on: the conversation Lambda gets the policy, and nothing else changes", () => {
    const env = conversationEnv(on);
    expect(JSON.parse(String(env[VERIFY_RUNS_ENV]))).toEqual({
      repos: ["acme/web"],
      hosts: ["api.staging.example.com"],
    });
    const rest = Object.fromEntries(Object.entries(env).filter(([key]) => key !== VERIFY_RUNS_ENV));
    expect(rest).toEqual(conversationEnv(off));
    // Apart from that variable, every stack is the same as with verify runs off.
    const withoutPolicy = text(on).replace(
      `,${JSON.stringify(VERIFY_RUNS_ENV)}:${JSON.stringify(String(env[VERIFY_RUNS_ENV]))}`,
      "",
    );
    expect(withoutPolicy).toBe(text(off));
  });

  it("gives no role access to verify environments, and the review proxy no verify hosts", () => {
    const all = text(on);
    expect(all).not.toContain("lgtmoose/verify");
    expect(all.split("api.staging.example.com").length - 1).toBe(1);
  });
});
