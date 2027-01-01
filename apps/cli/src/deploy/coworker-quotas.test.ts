import { deployConfigSchema, type DeployConfig } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";

import { coworkerQuotaNotes, modelKey, QUOTA_INCREASE_URL, type Quota } from "./coworker-quotas.js";

const pricing = {
  inputPerMTok: 3,
  outputPerMTok: 15,
  cacheWritePerMTok: 3.75,
  cacheReadPerMTok: 0.3,
};

function config(coworker: Record<string, unknown>): DeployConfig {
  return deployConfigSchema.parse({
    region: "us-east-1",
    allowedOrgs: ["acme"],
    providers: [{ id: "claude", harness: "claude-code", auth: "bedrock" }],
    coworker,
  });
}

const bedrock = config({
  enabled: true,
  model: { provider: "bedrock", id: "anthropic.claude-sonnet-4-5", maxTokens: 16_000, pricing },
});

const name = (kind: "input" | "output", model: string) =>
  `Bedrock Mantle ${kind} tokens per minute for ${model}`;

function lister(quotas: Quota[]) {
  const asked: string[] = [];
  return {
    asked,
    list: (code: string) => {
      asked.push(code);
      return Promise.resolve(quotas);
    },
  };
}

describe("modelKey", () => {
  it("matches a model id to the name a quota gives it", () => {
    expect(modelKey("anthropic.claude-sonnet-4-5")).toBe(modelKey("Anthropic Claude Sonnet 4.5"));
    expect(modelKey("us.anthropic.claude-haiku-4-5-20251001-v1:0")).toBe(
      modelKey("Claude Haiku 4.5"),
    );
  });

  it("keeps versions apart", () => {
    expect(modelKey("anthropic.claude-opus-5")).not.toBe(modelKey("Claude Opus 5.5"));
  });
});

describe("coworkerQuotaNotes", () => {
  it("checks nothing when the coworker is off or not on Bedrock", async () => {
    const { list, asked } = lister([]);
    expect(await coworkerQuotaNotes(config({}), list)).toBeUndefined();
    const onKey = config({ enabled: true, model: { id: "claude-sonnet-4-5", pricing } });
    expect(await coworkerQuotaNotes(onKey, list)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("reads the quotas as AWS's quota list names them now (NIC-2694)", async () => {
    const { list } = lister([
      {
        name: "[bedrock-mantle endpoint] Input tokens per minute for Claude Sonnet 4.5",
        value: 4000,
      },
      {
        name: "[bedrock-mantle endpoint] Output tokens per minute for Claude Sonnet 4.5",
        value: 40_000,
      },
      { name: name("input", "Claude Sonnet 4.5"), value: 200_000 },
    ]);
    const notes = await coworkerQuotaNotes(bedrock, list);
    expect(notes).toContain("are too low");
    expect(notes).toContain("input: 4,000 tokens a minute");
    expect(notes).not.toContain("- output");
  });

  it("gives both values when they're enough, reading Amazon Bedrock's quotas", async () => {
    const { list, asked } = lister([
      { name: name("input", "Anthropic Claude Sonnet 4.5"), value: 200_000 },
      { name: name("output", "Anthropic Claude Sonnet 4.5"), value: 40_000 },
      { name: name("input", "Anthropic Claude Opus 4.5"), value: 1 },
      { name: "On-demand InvokeModel tokens per minute for Anthropic Claude Sonnet 4.5", value: 1 },
    ]);
    expect(await coworkerQuotaNotes(bedrock, list)).toBe(
      "The coworker's Bedrock Mantle quotas for anthropic.claude-sonnet-4-5: input 200,000, output 40,000 tokens a minute.\n",
    );
    expect(asked).toEqual(["bedrock"]);
  });

  it("says which values are only AWS's defaults, and prefers the account's own (NIC-2697)", async () => {
    const { list } = lister([
      { name: name("input", "Claude Sonnet 4.5"), value: 10_000, isDefault: true },
      { name: name("output", "Claude Sonnet 4.5"), value: 40_000, isDefault: true },
      {
        name: "[bedrock-mantle endpoint] Input tokens per minute for Claude Sonnet 4.5",
        value: 200_000,
        isDefault: false,
      },
    ]);
    expect(await coworkerQuotaNotes(bedrock, list)).toBe(
      "The coworker's Bedrock Mantle quotas for anthropic.claude-sonnet-4-5: input 200,000, output 40,000 tokens a minute. AWS gave only its default for the output quota, and a new account's own can be lower: check it in Service Quotas in us-east-1 (Amazon Bedrock, search \"mantle\").\n",
    );
  });

  it("says so in a warning too, whichever quota is low", async () => {
    const quotas = [
      { name: name("input", "Claude Sonnet 4.5"), value: 4000 },
      { name: name("output", "Claude Sonnet 4.5"), value: 40_000 },
    ];
    for (const at of [0, 1]) {
      const { list } = lister(quotas.map((one, i) => ({ ...one, isDefault: i === at })));
      const note = await coworkerQuotaNotes(bedrock, list);
      expect(note).toContain("are too low");
      expect(note).toContain(
        `\n  AWS gave only its default for the ${at === 0 ? "input" : "output"} quota, and`,
      );
    }
  });

  it("warns when the input quota allows fewer than two requests, or output can't fit one reply", async () => {
    const { list } = lister([
      { name: name("input", "Claude Sonnet 4.5"), value: 31_999 },
      { name: name("output", "Claude Sonnet 4.5"), value: 15_999 },
    ]);
    const note = await coworkerQuotaNotes(bedrock, list);
    expect(note).toContain(
      "Warning: the coworker's Bedrock Mantle quotas for anthropic.claude-sonnet-4-5 are too low",
    );
    expect(note).toContain("input: 31,999 tokens a minute, under two requests of 16,000");
    expect(note).toContain("output: 15,999 tokens a minute, under one reply of 16,000");
    expect(note).toContain(QUOTA_INCREASE_URL);
    expect(note).toContain("Deploying anyway.");
  });

  it("doesn't warn at exactly enough", async () => {
    const { list } = lister([
      { name: name("input", "Claude Sonnet 4.5"), value: 32_000 },
      { name: name("output", "Claude Sonnet 4.5"), value: 16_000 },
    ]);
    expect(await coworkerQuotaNotes(bedrock, list)).not.toContain("Warning");
  });

  it("says where to look when no quota names the model", async () => {
    const { list } = lister([{ name: name("input", "Claude Opus 4.5"), value: 1 }]);
    expect(await coworkerQuotaNotes(bedrock, list)).toBe(
      "Note: couldn't find the coworker's Bedrock Mantle quotas for anthropic.claude-sonnet-4-5. Check them in Service Quotas in us-east-1 (Amazon Bedrock, search \"mantle\") before people use it.\n",
    );
  });
});
