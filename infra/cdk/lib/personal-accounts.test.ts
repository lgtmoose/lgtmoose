import { Template } from "aws-cdk-lib/assertions";
import {
  EXECUTION_HISTORY_LIMIT,
  MAX_PERSON_ACCOUNTS,
  PERSON_ATTEMPT_EVENTS,
  PERSON_EVENT_BUDGET,
  PERSON_LIMITED_ROUNDS,
  SANDBOX_TRIES,
  parseDeployConfig,
  personChainEvents,
  personWaitEvents,
  personalBatchPlan,
  type DeployConfigInput,
} from "@lgtmoose/config";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { appWithoutBundling } from "./test-utils.js";

/**
 * A batch's personal chain when its author has several accounts for a provider (NIC-2618): the
 * synthesized state machine, run here with stand-ins for its tasks.
 */

type Json = Record<string, unknown>;
interface State {
  Type: string;
  Next?: string;
  End?: boolean;
  Default?: string;
  Choices?: (Json & { Next: string })[];
  Parameters?: Json;
  Result?: unknown;
  ResultPath?: string | null;
  ResultSelector?: Json;
  Retry?: { ErrorEquals: string[]; MaxAttempts?: number }[];
  Catch?: { ErrorEquals: string[]; Next: string; ResultPath?: string | null }[];
  Branches?: Machine[];
  ItemProcessor?: Machine;
  Error?: string;
}
interface Machine {
  StartAt: string;
  States: Record<string, State>;
}

class TaskError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const at = (input: unknown, path: string): unknown =>
  path
    .replaceAll(/\[(\d+)\]/g, ".$1")
    .split(".")
    .slice(1)
    .reduce<unknown>((value, key) => (value as Json | undefined)?.[key], input);
/** A path that must be there, as Step Functions reads one anywhere but in `IsPresent`. */
const need = (input: unknown, path: string): unknown => {
  const value = at(input, path);
  if (value === undefined) throw new Error(`States.Runtime: no ${path}`);
  return value;
};

/** `Parameters` or `ResultSelector`: paths and the two intrinsics the personal chain uses. */
function fill(template: Json, input: unknown): Json {
  return Object.fromEntries(
    Object.entries(template).map(([key, value]) => {
      if (!key.endsWith(".$")) {
        const nested = typeof value === "object" && value !== null && !Array.isArray(value);
        return [key, nested ? fill(value as Json, input) : value];
      }
      const name = key.slice(0, -2);
      const text = String(value);
      const call = /^States\.(\w+)\((\$[^,]+), (.+)\)$/.exec(text);
      if (call === null) return [name, text.startsWith("$$") ? text : need(input, text)];
      const [, intrinsic, path, literal] = call as unknown as [string, string, string, string];
      const argument = JSON.parse(literal.replaceAll("'", '"')) as unknown;
      if (intrinsic === "MathAdd") return [name, Number(need(input, path)) + Number(argument)];
      if (intrinsic === "ArrayContains")
        return [name, (need(input, path) as unknown[]).includes(argument)];
      throw new Error(`unhandled intrinsic ${text}`);
    }),
  );
}

function holds(rule: Json, input: unknown): boolean {
  if (Array.isArray(rule.And)) return (rule.And as Json[]).every((r) => holds(r, input));
  if (Array.isArray(rule.Or)) return (rule.Or as Json[]).some((r) => holds(r, input));
  if (rule.Not !== undefined) return !holds(rule.Not as Json, input);
  const path = String(rule.Variable);
  if ("IsPresent" in rule) return (at(input, path) !== undefined) === rule.IsPresent;
  const value = need(input, path);
  if ("BooleanEquals" in rule) return value === rule.BooleanEquals;
  if ("NumericLessThan" in rule) return Number(value) < Number(rule.NumericLessThan);
  if ("NumericLessThanPath" in rule)
    return Number(value) < Number(need(input, String(rule.NumericLessThanPath)));
  throw new Error(`unhandled rule ${JSON.stringify(rule)}`);
}

const put = (input: Json, path: string | null | undefined, value: unknown): Json => {
  if (path === null) return input;
  if (path === undefined) return value as Json;
  return { ...input, [path.slice(2)]: value };
};

type Task = (state: string, parameters: Json) => unknown;
interface Trace {
  path: string[];
  events: number;
}

/**
 * Runs `machine` from `start` until it ends, or reaches a state in `stop`, adding the states it
 * enters to `trace` and the history events they make: entered and exited, a task's scheduled,
 * started and ended, and its busy retries all used.
 */
function run(
  machine: Machine,
  start: string,
  input: Json,
  task: Task,
  trace: Trace,
  stop: string[] = [],
): Json {
  let name: string | undefined = start;
  let data = input;
  while (name !== undefined) {
    trace.path.push(name);
    if (trace.path.length > 5_000) throw new Error("the state machine doesn't end");
    if (stop.includes(name)) return data;
    const state: State = machine.States[name]!;
    trace.events += 2;
    const go = (path: string | null | undefined, value: unknown): void => {
      data = put(data, path, value);
      name = state.End === true ? undefined : state.Next;
    };
    if (state.Type === "Pass") {
      go(
        state.ResultPath,
        state.Parameters === undefined ? (state.Result ?? {}) : fill(state.Parameters, data),
      );
    } else if (state.Type === "Choice") {
      name = state.Choices!.find((rule) => holds(rule, data))?.Next ?? state.Default;
    } else if (state.Type === "Wait") {
      name = state.Next;
    } else if (state.Type === "Succeed") {
      name = undefined;
    } else if (state.Type === "Fail") {
      throw new TaskError(state.Error!);
    } else {
      try {
        let result: unknown;
        if (state.Type === "Parallel") {
          trace.events += 2;
          const [branch] = state.Branches!;
          const output = [run(branch!, branch!.StartAt, data, task, trace)];
          result = fill(state.ResultSelector!, output);
        } else {
          const busy = state.Retry?.find((r) => r.ErrorEquals.includes("Lgtmoose.CredentialBusy"));
          trace.events += 4 + 3 * (busy?.MaxAttempts ?? 0);
          result = task(name, fill(state.Parameters ?? {}, data));
        }
        go(state.ResultPath, result);
      } catch (error) {
        if (!(error instanceof TaskError)) throw error;
        const caught = state.Catch?.find(
          (c) => c.ErrorEquals.includes(error.code) || c.ErrorEquals.includes("States.ALL"),
        );
        if (caught === undefined) throw error;
        data = put(data, caught.ResultPath, { Error: error.code });
        name = caught.Next;
      }
    }
  }
  return data;
}

function synth(providers: DeployConfigInput["providers"]): Record<string, State> {
  const config = parseDeployConfig({ allowedOrgs: ["lgtmoose"], providers });
  const template = Template.fromStack(buildApp(config, appWithoutBundling()).workflow);
  const [machine] = Object.values(template.findResources("AWS::StepFunctions::StateMachine"));
  const [, parts] = (
    machine as { Properties: { DefinitionString: { "Fn::Join": [string, unknown[]] } } }
  ).Properties.DefinitionString["Fn::Join"];
  const text = parts.map((part) => (typeof part === "string" ? part : "REF")).join("");
  return (JSON.parse(text) as Machine).States;
}

const LEASE = { slot: 0, holder: "h".repeat(16), versionId: "v1" };
/** What a stand-in broker's release answers. */
const released = (reason: string, again?: boolean) => ({
  fallback: reason !== "reviewed",
  reason,
  limited: reason === "plan_limit",
  ...(again === undefined ? {} : { again }),
});

type Person = Json & { providers: string[] };
/** Where a batch's personal chain goes, and what its releases were told. */
function batch(
  items: Machine,
  person: Person,
  answers: {
    lease?: (provider: string) => unknown;
    release: (provider: string) => unknown;
    /** The rounds the broker lets it wait, at most the state machine's own. */
    rounds?: number;
  },
  kind: "" | "Verify" = "",
) {
  const trace: Trace = { path: [], events: 0 };
  const follows: { tries?: number; round: number }[] = [];
  const task: Task = (state, parameters) => {
    const provider = String(parameters.providerId);
    if (state.startsWith("Lease-")) return answers.lease?.(provider) ?? LEASE;
    if (state.startsWith("Presign-")) return { urls: "u" };
    if (state.startsWith("PersonalWaitCheck")) {
      return { wait: Number(parameters.round) + 1 < (answers.rounds ?? Number(parameters.rounds)) };
    }
    if (state.startsWith("Release-")) {
      follows.push(parameters.follow as { tries?: number; round: number });
      return answers.release(provider);
    }
    return {};
  };
  const input = { runId: "r", index: 0, item: { index: 0, person: { userId: 7, ...person } } };
  const ends = kind === "" ? "Attempt" : "AttemptVerify";
  run(items, kind === "" ? "Personal?" : "PersonalVerify?", input, task, trace, [ends]);
  return { ...trace, follows };
}

const personal = (id: string) => ({
  id,
  harness: "claude-code" as const,
  credentials: "personal" as const,
  auth: "oauth-token" as const,
});
const DEPLOYED: DeployConfigInput["providers"] = [
  { id: "bedrock", harness: "claude-code", auth: "bedrock" },
  { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
  personal("claude"),
];

describe("a personal chain's extra tries", () => {
  let items: Machine;
  let verify: Machine;
  beforeAll(() => {
    const states = synth(DEPLOYED);
    items = states.Batches!.ItemProcessor!;
    verify = states.Verify!.ItemProcessor!;
  }, 120_000);
  const attempts = (path: string[]) => path.filter((name) => /^Attempt-\w*Person-/.test(name));

  it("goes exactly the way it went before accounts, for an author with one each", () => {
    // Every way a batch's chain ends, under each policy. The snapshot was written by the state
    // machine from before accounts (NIC-2618).
    const outcomes: Record<string, Parameters<typeof batch>[2]> = {
      reviewed: { release: () => released("reviewed") },
      limited: { release: () => released("plan_limit") },
      refused: { release: () => released("auth") },
      "limited, then the other reviews": {
        release: (id) => released(id === "codex" ? "plan_limit" : "reviewed"),
      },
      "resting already": {
        lease: () => ({ none: "cooling down", limited: true, stored: true }),
        release: () => ({}),
      },
      "none stored": {
        lease: () => ({ none: "none stored", limited: false, stored: false }),
        release: () => ({}),
      },
      busy: {
        lease: () => {
          throw new TaskError("Lgtmoose.CredentialBusy");
        },
        release: () => ({}),
      },
      "release unknown": {
        release: () => {
          throw new TaskError("Lgtmoose.PersonReleaseLimited");
        },
      },
    };
    const policies: Record<string, Json> = {
      "next, then shared": {},
      shared: { moveOnWhenLimited: true },
      "next, then waits": { waitWhenLimited: true },
      wait: { waitWhenLimited: true, stayWhenLimited: true },
      "waits, one pass": { waitWhenLimited: true, onePass: true },
    };
    const lines = Object.entries(policies).flatMap(([policy, flags]) =>
      Object.entries(outcomes).map(([outcome, answers]) => {
        const { path } = batch(
          items,
          { providers: ["codex", "claude"], ...flags },
          { ...answers, rounds: 2 },
        );
        return `${policy} | ${outcome}: ${path.join(" > ")}`;
      }),
    );
    return expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(
      "./__snapshots__/one-account-chain.txt",
    );
  });

  it("tries the same provider again while its broker says so, then goes on", () => {
    const twoClaudes = { providers: ["codex", "claude"], extraTries: 1 };
    let left = 1;
    const second = batch(items, twoClaudes, {
      release: (id) =>
        id === "claude" && left-- > 0
          ? released("plan_limit", true)
          : released(id === "claude" ? "reviewed" : "plan_limit"),
    });
    expect(attempts(second.path)).toEqual([
      "Attempt-Person-codex",
      "Attempt-Person-claude",
      "Attempt-Person-claude",
    ]);
    expect(second.follows.map(({ tries }) => tries)).toEqual([0, 0, 1]);
    expect(second.path.at(-1)).toBe("BatchDone-Person-claude");
  });

  it("tries again before the shared providers, a wait or an end, under every policy", () => {
    for (const flags of [
      {},
      { moveOnWhenLimited: true },
      { waitWhenLimited: true },
      { waitWhenLimited: true, stayWhenLimited: true },
      { waitWhenLimited: true, onePass: true },
    ]) {
      let first = true;
      const { path } = batch(
        items,
        { providers: ["claude"], extraTries: 1, ...flags },
        {
          release: () => {
            const limited = first;
            first = false;
            return limited ? released("plan_limit", true) : released("reviewed");
          },
        },
      );
      expect(attempts(path)).toHaveLength(2);
      expect(path.at(-1)).toBe("BatchDone-Person-claude");
    }
  });

  it("never tries again more than prepare allowed, whatever the broker answers", () => {
    const always = { release: () => released("plan_limit", true) };
    // Without extra tries, on an older manifest or for one account each: none.
    expect(attempts(batch(items, { providers: ["claude"] }, always).path)).toHaveLength(1);
    for (const extraTries of [1, MAX_PERSON_ACCOUNTS - 1]) {
      for (const [states, kind] of [
        [items, ""],
        [verify, "Verify"],
      ] as const) {
        const person = { providers: ["claude"], extraTries };
        expect(attempts(batch(states, person, always, kind).path)).toHaveLength(1 + extraTries);
        // Counted again each round of a wait.
        const waits = batch(states, { ...person, waitWhenLimited: true }, always, kind);
        expect(attempts(waits.path)).toHaveLength(PERSON_LIMITED_ROUNDS * (1 + extraTries));
        expect(Math.max(...waits.follows.map(({ tries }) => tries!))).toBe(extraTries);
      }
    }
    // An older broker says nothing: as for one account.
    const old = { release: () => released("plan_limit") };
    expect(attempts(batch(items, { providers: ["claude"], extraTries: 4 }, old).path)).toHaveLength(
      1,
    );
  });
});

describe("the history a personal chain's extra tries may take", () => {
  it("stays under the limit with the most accounts, providers, rounds and batches", () => {
    const always = { release: () => released("plan_limit", true) };
    // Every other state's events come out of what the budget leaves, as before accounts.
    expect(PERSON_EVENT_BUDGET).toBeLessThan(EXECUTION_HISTORY_LIMIT);
    let most = 0;
    for (const count of [1, 2, 4]) {
      const ids = Array.from({ length: count }, (_, i) => `p${i}`);
      const states = synth([
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        ...ids.map(personal),
      ]);
      for (const machine of [states.Batches!.ItemProcessor!, states.Verify!.ItemProcessor!]) {
        const kind = machine === states.Batches!.ItemProcessor ? "" : "Verify";
        for (const accounts of [1, 2, MAX_PERSON_ACCOUNTS]) {
          const tries = count * accounts;
          const person = {
            providers: ids,
            ...(accounts === 1 ? {} : { extraTries: tries - count }),
            waitWhenLimited: true,
          };
          // Counted from the definition, every lease waiting for a slot as long as it can.
          const once = batch(machine, { ...person, onePass: true }, always, kind).events;
          const waits = batch(machine, person, always, kind).events;
          // Its sandboxes' own retries, which only a try that ends the wait can add.
          const retries = tries * PERSON_ATTEMPT_EVENTS * (SANDBOX_TRIES - 1);
          expect(waits + retries).toBeLessThanOrEqual(personWaitEvents(tries));
          // A pass with no wait; the round's own steps aren't in `personChainEvents`.
          expect(once).toBeLessThanOrEqual(personChainEvents(tries) + 40);
          for (const batches of [1, 10, 100, 1000]) {
            const plan = personalBatchPlan(tries, batches);
            const worst = plan.waiting * (waits + retries) + (plan.personal - plan.waiting) * once;
            most = Math.max(most, worst);
          }
        }
      }
    }
    expect(most).toBeGreaterThan(PERSON_EVENT_BUDGET / 2);
    expect(most).toBeLessThanOrEqual(PERSON_EVENT_BUDGET);
  }, 240_000);
});
