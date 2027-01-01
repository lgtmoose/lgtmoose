import { Validator, type OutputUnit, type SchemaDraft } from "@cfworker/json-schema";

import {
  fitsCard,
  MAX_SUMMARY_CHARS,
  SourceWriteLimitError,
  summarizeCall,
  type HeldAction,
  type PendingActionStore,
} from "../approvals/index.js";
import type {
  Decide,
  Label,
  LabelledField,
  PendingAction,
  PendingActionState,
  Principal,
  RunToken,
  ToolDescriptor,
  ToolErrorCode,
  ToolGateway,
  ToolResult,
} from "../contracts/index.js";
import { ToolReportedError } from "./mcp-source.js";
import { NotConnectedError, TeamTokenRefusedError } from "./sources.js";

/** One place tools come from: GitHub, Linear, Sentry or a custom MCP server. */
export interface ToolSource {
  /** A short name, used as the prefix of its tools' names: `linear`, `sentry`. */
  readonly name: string;
  /** The source's own tools, as it describes them. */
  listTools(principal: Principal): Promise<readonly ToolDescriptor[]>;
  /** Calls one tool for this person, with the credential the source uses for them. Throws on failure. */
  call(
    principal: Principal,
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
  /** Labels each field of a result. The label comes from the source, never from the model. */
  label(principal: Principal, tool: string, result: unknown): readonly LabelledField[];
}

/** What the gateway keeps of a run: its token, and the turn it is for, which the token leaves out. */
export interface RunRecord extends RunToken {
  /** The same for every run of one chat message's turn (NIC-2070). */
  readonly turnId?: string;
}

/** The gateway's own record of each turn, written when the turn starts. */
export interface RunStore {
  get(runId: string): Promise<RunRecord | undefined>;
}

export interface AuditEntry {
  readonly at: string;
  readonly runId: string;
  /** Undefined when the token named no run. */
  readonly personId: string | undefined;
  readonly tool: string;
  /** The argument names only; values aren't logged. */
  readonly argNames: readonly string[];
  readonly outcome: "ok" | ToolErrorCode;
  /** Bytes of the result's JSON, when the call succeeded. */
  readonly resultBytes?: number;
}

export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
}

/** One write tool and the Slack user ids of the people who may ask for it (`coworker.writes`). */
export interface WriteAllowance {
  /** The tool's gateway name, `<source>__<tool>`. */
  readonly tool: string;
  readonly people: readonly string[];
  /** The tool that undoes this write with the same arguments (NIC-1909); none when it has no undo. */
  readonly undo?: string | undefined;
}

/** How the gateway holds writes (NIC-1890). Without it, no write is offered or called. */
export interface WriteHold {
  /** Who may ask for which write tool. Empty, writes are off. */
  readonly allow: readonly WriteAllowance[];
  readonly decide: Decide;
  readonly actions: PendingActionStore;
  /** How long a held write waits for approval. */
  readonly approvalMinutes: number;
  /**
   * The most writes held for one person and one source in an hour (NIC-1915). Past it, that
   * person's new write to the source is refused and nothing is held; others' go on. Unset, there is
   * no limit.
   */
  readonly perPersonPerSourcePerHour?: number;
  /**
   * Shows a newly held action to its asker, for approval: its card, by DM (NIC-1895). Called when
   * `hold` stores it, and again when a new worker finds it still pending, since the earlier one may
   * have stopped before it sent the card (NIC-2070). Both cards name the same action, so it can be
   * decided once. If it throws, the failure's kind is logged and the model is
   * told the asker got no card, so it can say so.
   */
  readonly announce?: (action: PendingAction) => Promise<void>;
  /**
   * Whether an admin turned writes off for this source, or every write (NIC-1900). While they are,
   * a write is refused and nothing is held. If it throws, the write is refused too.
   */
  readonly writesOff?: (source: string) => Promise<boolean>;
}

export interface GatewayConfig {
  readonly sources: readonly ToolSource[];
  readonly runs: RunStore;
  readonly audit: AuditLog;
  /** Gateway names (`<source>__<tool>`) never offered or called, whatever the token lists. */
  readonly excluded: readonly string[];
  readonly now?: () => Date;
  /**
   * Where a source that fails to list its tools is logged (NIC-1678), and tools a run lists that
   * the source doesn't offer its asker (NIC-2225).
   */
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
  /** Writes held for approval (NIC-1890). Unset, the gateway offers and calls read-only tools only. */
  readonly writes?: WriteHold;
}

/** A source that failed to list its tools. `refused`: it refused the team's token (NIC-2686). */
export interface UnansweredSource {
  readonly name: string;
  readonly refused: boolean;
}

/** The gateway with what a turn asks it besides the tools. */
export interface TurnGateway extends ToolGateway {
  /**
   * The sources that failed when `listTools` last ran for this token, of those the run lists a
   * tool of (NIC-2243). Empty before it ran.
   */
  unanswered(token: RunToken): readonly UnansweredSource[];
}

const SEPARATOR = "__";

/** The most tool names one log line gives. */
const MAX_LOGGED_TOOLS = 100;
/** What `allowedTools` accepts: a source's other names can't be listed, so they aren't logged. */
const LISTABLE_TOOL = /^[a-z]+__[\w.-]{1,128}$/;

/**
 * The tool gateway (NIC-1425). Every call:
 * - is checked against the gateway's own record of the run, read by the token's `runId`. The
 *   principal and tool list come from that record, never from the token the caller passed, and a
 *   token that differs from it is refused. Run ids must be unguessable (random UUIDs).
 * - may name only a tool that the run's record lists, that isn't excluded by name, and that its
 *   source marks read-only or that `writes` lets the asker ask for (below);
 * - is checked against the tools its source listed when `listTools` ran for this token, or lists
 *   them now if it didn't, so a source that changes a tool during a turn is seen at the next one;
 * - goes to the source with the run's principal, and comes back with the source's labels;
 * - is written to the audit log, with argument names but not their values.
 *
 * Tools are offered as `<source>__<tool>`. Arguments must be an object that matches the tool's
 * `inputSchema` (`checkArguments`); otherwise nothing is sent to the source. A schema the validator
 * can't read fails the call closed, as `tool-failed`.
 *
 * Writes (NIC-1890). A tool that isn't read-only is offered and callable only when the run's
 * record lists it, as every tool must be (so `allowedTools` lists it too), it isn't excluded, and
 * a `writes.allow` entry names that exact tool and lists the asker's Slack user id. The asker's
 * right to make the change is that list: the write will run as the coworker's bot (NIC-1892),
 * which can write where the asker can't. Such a call is checked as a read is, then never sent to
 * the source: `decide` is asked about a `write` sink, `destructive` always, since no contract
 * carries the source's hint. On `ask`, the call is stored as a pending action (`holdWrite`) and
 * answered `held-for-approval` with its id; on `refuse`, or a `run` this version never acts on, it
 * is answered `tool-not-allowed`, the code for a call this run may not make.
 *
 * Not covered:
 * - the fields a write carries. The label `decide` gets says the arguments are the asker's own
 *   data, readable by them alone. That holds only under today's v0 labels, where every tool
 *   result is readable by the asker alone (`askerOnly`), so nothing the model read could reach a
 *   write the asker couldn't read. Once labels per team land (NIC-1426), the gateway must decide
 *   each field the write carries.
 * - a repeated call in one run gets the action already held, whatever its state, and hears
 *   what became of one that no longer waits.
 */
export function createGateway(config: GatewayConfig): TurnGateway {
  const unanswered = new WeakMap<RunToken, readonly UnansweredSource[]>();
  /** The tools each source offered a run, by the source's name, so a call doesn't list them again. */
  const offers = new WeakMap<RunToken, Map<string, Awaited<ReturnType<typeof readTools>>>>();
  const now = config.now ?? (() => new Date());
  const sources = new Map(config.sources.map((source) => [source.name, source]));
  const excluded = new Set(config.excluded);
  /** Whether each held write's card was sent, by action id. A card that failed is forgotten. */
  const cards = new Map<string, Promise<boolean>>();

  async function runFor(token: RunToken): Promise<RunRecord | undefined> {
    const run = await config.runs.get(token.runId);
    if (run === undefined || !sameRun(run, token)) {
      return undefined;
    }
    const expires = Date.parse(run.expiresAt);
    return Number.isNaN(expires) || now().getTime() >= expires ? undefined : run;
  }

  const log = config.log ?? ((message, detail) => console.warn(message, detail));

  /** Whether `writes` lets the run's asker ask for this write tool. Only Slack accounts are listed. */
  const mayAskToWrite = (name: string, principal: Principal): boolean =>
    principal.chat.platform === "slack" &&
    (config.writes?.allow ?? []).some(
      (entry) => entry.tool === name && entry.people.includes(principal.chat.userId),
    );

  /**
   * Logs the source's tools that the run lists but the asker can't be offered (NIC-2225): the
   * source doesn't list them, as when it renamed one, or doesn't mark them read-only and `writes`
   * names them for no one. The line gives the names that would work. A custom source may list
   * different tools for each person, so the line speaks of this asker only. An empty list says
   * nothing: a custom source may have no tools for this person.
   */
  function reportUnusable(source: ToolSource, tools: readonly ToolDescriptor[], run: RunToken) {
    if (tools.length === 0) return;
    const readOnly = new Map(tools.map((tool) => [tool.name, tool.readOnly]));
    const unusable = run.allowedTools.filter(
      (name) =>
        name.startsWith(`${source.name}${SEPARATOR}`) &&
        !excluded.has(name) &&
        readOnly.get(name) !== true &&
        !(readOnly.has(name) && config.writes?.allow.some((entry) => entry.tool === name)),
    );
    if (unusable.length === 0) return;
    log("coworker: tools in allowedTools weren't offered for a question", {
      source: source.name,
      notListedForAsker: unusable.filter((name) => !readOnly.has(name)),
      notMarkedReadOnly: unusable.filter((name) => readOnly.has(name)),
      readOnlyTools: tools
        .filter(
          (tool) => tool.readOnly && !excluded.has(tool.name) && LISTABLE_TOOL.test(tool.name),
        )
        .map((tool) => tool.name)
        .slice(0, MAX_LOGGED_TOOLS),
    });
  }

  /** The source's tools the run may call. `listed` gets every tool the source has. */
  async function readTools(
    source: ToolSource,
    run: RunToken,
    listed?: (tools: readonly ToolDescriptor[]) => void,
  ) {
    const tools = (await source.listTools(run.principal)).map((tool) => ({
      ...tool,
      name: `${source.name}${SEPARATOR}${tool.name}`,
      own: tool.name,
    }));
    listed?.(tools);
    return tools.filter(
      (tool) =>
        !excluded.has(tool.name) &&
        run.allowedTools.includes(tool.name) &&
        (tool.readOnly || mayAskToWrite(tool.name, run.principal)),
    );
  }

  return {
    async listTools(token) {
      const run = await runFor(token);
      if (run === undefined) {
        return [];
      }
      // A source that fails to list offers no tools this time; the other sources still do. The
      // failure is logged with the source's name and the error's kind, never its message, which
      // could quote the source's answer (NIC-1678).
      const lists = await Promise.allSettled(
        config.sources.map((source) =>
          readTools(source, run, (tools) => reportUnusable(source, tools, run)),
        ),
      );
      const failed: UnansweredSource[] = [];
      const offer = new Map<string, Awaited<ReturnType<typeof readTools>>>();
      offers.set(token, offer);
      config.sources.forEach(({ name }, index) => {
        const list = lists[index];
        if (list?.status === "fulfilled") offer.set(name, list.value);
        // One the asker hasn't connected isn't a failure: the turn's own note names it.
        if (list?.status !== "rejected" || list.reason instanceof NotConnectedError) return;
        log("coworker: a tool source failed to list its tools", {
          source: name,
          ...errorKind(list.reason),
        });
        if (run.allowedTools.some((tool) => tool.startsWith(`${name}${SEPARATOR}`))) {
          failed.push({ name, refused: list.reason instanceof TeamTokenRefusedError });
        }
      });
      unanswered.set(token, failed);
      return lists
        .flatMap((list) => (list.status === "fulfilled" ? list.value : []))
        .map(({ own: _own, ...tool }) => tool);
    },

    unanswered: (token) => unanswered.get(token) ?? [],

    async call(token, call) {
      const run = await runFor(token);
      const args = isObject(call.args) ? call.args : undefined;
      const audit = (outcome: AuditEntry["outcome"], resultBytes?: number) =>
        config.audit.record({
          at: now().toISOString(),
          runId: token.runId,
          personId: run?.principal.personId,
          tool: call.name,
          argNames: args === undefined ? [] : Object.keys(args),
          outcome,
          ...(resultBytes === undefined ? {} : { resultBytes }),
        });
      const refuse = async (
        code: Exclude<ToolErrorCode, "held-for-approval">,
        message: string,
      ): Promise<ToolResult> => {
        await audit(code);
        return { ok: false, error: { code, message } };
      };

      // A sign-in that stopped working during the turn (NIC-2401): the note on what to connect was
      // written before it. The source's name comes from the deploy config.
      const failed = (error: unknown, from: Readonly<Record<string, string>>) => {
        if (error instanceof NotConnectedError) {
          return refuse(
            "tool-failed",
            `The tool ${call.name} failed: the asker's sign-in to \`${error.source}\` is missing or no longer works. Tell them to run \`/coworker connect ${error.source}\`.`,
          );
        }
        // Names the source or a tool it offers, never `call.name`, which the model wrote (NIC-2573).
        log("coworker: a tool call failed", { ...from, ...errorKind(error) });
        if (error instanceof TeamTokenRefusedError) {
          return refuse(
            "tool-failed",
            `The tool ${call.name} failed: \`${error.source}\` refused the team's token. Say that an admin must check that token, since trying again won't help.`,
          );
        }
        // The source answered with an error, as MCP servers do for an unknown id or a value they don't
        // take, and often for no access or trouble of their own (NIC-2589). Its text stays out.
        const reported =
          error instanceof ToolReportedError
            ? " Its source answered with an error, whose text isn't shown: the item may not exist, a value may be wrong, or the source may not allow it or may have trouble of its own. You can't tell which, so don't say which it was. Check the arguments before you call it again."
            : "";
        return refuse("tool-failed", `The tool ${call.name} failed.${reported}`);
      };

      if (run === undefined) {
        return refuse("token-invalid", "This run's token is missing, expired or not valid.");
      }
      const source = sources.get(call.name.split(SEPARATOR, 1)[0] ?? "");
      if (source === undefined) {
        return refuse("tool-not-allowed", `The tool ${call.name} isn't available to this run.`);
      }
      let offered;
      try {
        offered = offers.get(token)?.get(source.name) ?? (await readTools(source, run));
      } catch (error) {
        return failed(error, { source: source.name });
      }
      const tool = offered.find((candidate) => candidate.name === call.name);
      if (tool === undefined) {
        return refuse("tool-not-allowed", `The tool ${call.name} isn't available to this run.`);
      }
      if (args === undefined) {
        return refuse("invalid-arguments", "The arguments must be an object.");
      }
      const checked = checkArguments(tool.inputSchema, args);
      if (checked.kind === "unreadable-schema") {
        return refuse("tool-failed", `The tool ${call.name} failed: its schema can't be checked.`);
      }
      if (checked.kind === "mismatch") {
        return refuse(
          "invalid-arguments",
          `The arguments don't match ${call.name}: ${checked.problems}`,
        );
      }

      if (!tool.readOnly) {
        // A source drops a name it doesn't know, so the approver would approve what never happens.
        const taken = namesTaken(tool.inputSchema);
        if (taken !== undefined && !Object.keys(args).every((name) => taken.has(name))) {
          return refuse(
            "invalid-arguments",
            `The arguments don't match ${call.name}: it doesn't take every name you gave. It takes: ${[...taken].join(", ")}.`,
          );
        }
        // Offered only with `writes` (`readTools`), so `config.writes` is set here.
        const writes = config.writes;
        if (writes === undefined) {
          return refuse("tool-not-allowed", `The tool ${call.name} isn't available to this run.`);
        }
        return holdWrite(
          writes,
          run,
          source.name,
          call.name,
          args,
          now(),
          audit,
          refuse,
          log,
          cards,
        );
      }

      let fields: readonly LabelledField[];
      let resultBytes: number;
      try {
        const result = await source.call(run.principal, tool.own, args);
        // A result the source can't label is a failure: nothing unlabelled reaches the model.
        fields = source.label(run.principal, tool.own, result);
        resultBytes = byteLength(result);
      } catch (error) {
        return failed(error, { tool: tool.name });
      }
      await audit("ok", resultBytes);
      return { ok: true, fields };
    },
  };
}

/**
 * Holds a checked write call (NIC-1890): `decide` on a destructive `write` sink, with a label that
 * says the arguments are the asker's own (see `createGateway`'s "Not covered"). Nothing is sent to
 * the source. A store that fails fails the call, as `tool-failed`; an audit row that fails after
 * the hold is logged, and the call is still answered with the held action.
 */
async function holdWrite(
  writes: WriteHold,
  run: RunRecord,
  source: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  createdAt: Date,
  audit: (outcome: AuditEntry["outcome"]) => Promise<void>,
  refuse: (
    code: Exclude<ToolErrorCode, "held-for-approval">,
    message: string,
  ) => Promise<ToolResult>,
  log: (message: string, detail: Readonly<Record<string, unknown>>) => void,
  cards: Map<string, Promise<boolean>>,
): Promise<ToolResult> {
  const label: Label = {
    source,
    readers: { kind: "people", personIds: [run.principal.personId] },
    trusted: false,
  };
  if (writes.writesOff !== undefined) {
    let off: boolean;
    try {
      off = await writes.writesOff(source);
    } catch (error) {
      log("coworker: couldn't read whether writes are off", { tool, ...errorKind(error) });
      return refuse(
        "tool-failed",
        `The write ${tool} failed: I couldn't check whether writes are on.`,
      );
    }
    if (off) {
      return refuse(
        "tool-not-allowed",
        `The write ${tool} isn't available: an admin turned writes off, for ${source} or for every source. Nothing was sent or held.`,
      );
    }
  }
  const decision = writes.decide({ kind: "write", tool, destructive: true }, label, run.principal);
  if (decision.outcome === "refuse") {
    return refuse("tool-not-allowed", `The write ${tool} isn't allowed: ${decision.reason}`);
  }
  if (decision.outcome !== "ask") {
    // A write runs only once a person approves it; this version never runs one.
    return refuse("tool-not-allowed", `The write ${tool} isn't allowed without an approval.`);
  }
  const summary = summarizeCall(tool, args);
  if (!fitsCard(summary)) {
    return refuse(
      "invalid-arguments",
      `The write ${tool} is too long to show the asker whole for approval: all its arguments together may have about ${String(MAX_SUMMARY_CHARS)} characters. Nothing was sent or held. Shorten it, or tell the asker it is too long.`,
    );
  }
  let held: HeldAction;
  try {
    held = await writes.actions.hold({
      // By turn, so a turn that runs again after a crash holds a write once (NIC-2070).
      runId: run.turnId ?? run.runId,
      principal: run.principal,
      ...(run.place === undefined ? {} : { place: run.place }),
      tool,
      args,
      summary,
      approvers: decision.approvers,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + writes.approvalMinutes * 60_000),
      ...(writes.perPersonPerSourcePerHour === undefined
        ? {}
        : { perPersonPerSourcePerHour: writes.perPersonPerSourcePerHour }),
    });
  } catch (error) {
    if (error instanceof SourceWriteLimitError) {
      return refuse(
        "tool-not-allowed",
        `The write ${tool} isn't available now: the asker already has ${String(writes.perPersonPerSourcePerHour)} writes to ${source} held in the last hour, the most an hour allows. Nothing was sent or held. It can be tried again once fewer of their writes to ${source} are held in the last hour.`,
      );
    }
    log("coworker: couldn't hold a write for approval", { tool, ...errorKind(error) });
    return refuse("tool-failed", `The write ${tool} couldn't be held for approval.`);
  }
  const actionId = held.action.id;
  // The action is held, so the model gets its id even when the audit row can't be written; the
  // failure is logged with the error's kind, never its message.
  try {
    await audit("held-for-approval");
  } catch (error) {
    log("coworker: couldn't audit a held write", { tool, actionId, ...errorKind(error) });
  }
  const { announce } = writes;
  const expired = Date.parse(held.action.expiresAt) <= createdAt.getTime();
  const state = held.action.state === "pending" && expired ? "expired" : held.action.state;
  // Equal calls share one card, and each hears whether it was sent.
  let card = cards.get(actionId);
  if (card === undefined && announce !== undefined && state === "pending") {
    card = announce(held.action).then(
      () => true,
      (error: unknown) => {
        cards.delete(actionId);
        const detail = { tool, actionId, ...errorKind(error) };
        log("coworker: couldn't send a held write's approval card", detail);
        return false;
      },
    );
    cards.set(actionId, card);
  }
  let message: string;
  if (state !== "pending") {
    message = `Nothing new was sent: this turn already held the write ${tool} as action ${actionId}, and ${STANDINGS[state]}. Calling it again changes nothing.`;
  } else if ((await card) === false) {
    message = `Nothing was sent: the write ${tool} is held as action ${actionId}, but its approval card couldn't be sent to the asker now. Unless an earlier card reached them, it can't be approved yet. The same call with the same arguments tries to send it again.`;
  } else {
    const where = card === undefined ? "" : ", on a card sent to them by DM";
    message = `Nothing was sent: the write ${tool} is held as action ${actionId}, and waits for the asker's approval${where}.`;
  }
  return { ok: false, error: { code: "held-for-approval", message, actionId } };
}

/** What became of a held write that no longer waits, for the model. */
const STANDINGS: Readonly<Record<Exclude<PendingActionState, "pending">, string>> = {
  approved: "it was approved and is being made",
  done: "it was approved and has been made",
  failed: "it was approved, but it failed or its outcome isn't known",
  denied: "the asker denied it",
  expired: "it expired before anyone approved it",
};

/** At most this many problems are named back to the model. */
const MAX_ISSUES = 3;

/** What `checkArguments` found. */
export type ArgumentCheck =
  | { readonly kind: "ok" }
  | { readonly kind: "mismatch"; readonly problems: string }
  | { readonly kind: "unreadable-schema" };

/**
 * Checks arguments against a tool's JSON Schema with `@cfworker/json-schema`, a full validator that
 * interprets the schema (no generated code). Its draft is read from `$schema`; with none, 2020-12,
 * as MCP says. `format` is enforced.
 *
 * Gives "ok"; the problems found; or "unreadable-schema" when the validator throws, as when it
 * reaches a `$ref` to another document. A problem names where it is and the schema rule it breaks,
 * never a value: the validator's own messages quote values, so they are not used, and a key in the
 * arguments that the schema doesn't name is shown as `<key>`.
 *
 * A `pattern` the validator can't compile (it compiles with the `u` flag, so `\-` outside a class
 * or Python's `(?P<x>...)` won't) makes every call that reaches it fail as unreadable.
 *
 * Not covered: a schema whose `pattern` is slow to match, or whose unions recurse, so that a deep
 * argument tree takes seconds to check (the schema is the source's); and OpenAPI 3.0 forms that
 * aren't JSON Schema, such as `nullable` and a boolean `exclusiveMinimum` or `exclusiveMaximum`.
 */
export function checkArguments(
  inputSchema: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): ArgumentCheck {
  let errors: readonly OutputUnit[];
  try {
    const result = new Validator(inputSchema, draftOf(inputSchema), false).validate(args);
    if (result.valid) return { kind: "ok" };
    errors = result.errors;
  } catch {
    return { kind: "unreadable-schema" };
  }
  const named = declaredNames(inputSchema);
  const leaves = errors.filter((error) => !SUMMARY_KEYWORDS.has(error.keyword));
  const problems = [
    ...new Set((leaves.length > 0 ? leaves : errors).map((error) => describe(error, named, args))),
  ];
  const shown = problems.slice(0, MAX_ISSUES);
  const more = problems.length - shown.length;
  return {
    kind: "mismatch",
    problems: shown.join("; ") + (more > 0 ? `; and ${more} more` : ""),
  };
}

/** Keywords whose error only says that a part below it failed; that part has its own error. */
const SUMMARY_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "additionalProperties",
  "items",
  "prefixItems",
  "additionalItems",
  "$ref",
  "$recursiveRef",
  "$dynamicRef",
  "allOf",
]);

function draftOf(schema: Readonly<Record<string, unknown>>): SchemaDraft {
  const declared = typeof schema.$schema === "string" ? schema.$schema : "";
  if (declared.includes("draft-04")) return "4";
  if (declared.includes("draft-06") || declared.includes("draft-07")) return "7";
  if (declared.includes("2019-09")) return "2019-09";
  return "2020-12";
}

function describe(error: OutputUnit, named: ReadonlySet<string>, args: unknown): string {
  const where = placeOf(error.instanceLocation, named, args);
  if (error.keyword === "false") return `${where}: is not allowed`;
  if (error.keyword === "required") {
    // The missing name comes from the schema's `required` list, not from the arguments.
    const missing = /required property "(.*)"/.exec(error.error)?.[1];
    if (missing !== undefined) return `${where}: is missing "${missing}"`;
  }
  return `${where}: breaks the schema's "${error.keyword}" rule`;
}

/**
 * The instance location as a dotted path. A segment is shown when it is an index into an array or
 * a key the schema names; any other key, digits included, is hidden.
 */
function placeOf(location: string, named: ReadonlySet<string>, args: unknown): string {
  const segments = location
    .replace(/^#\/?/, "")
    .split("/")
    .filter((segment) => segment !== "");
  if (segments.length === 0) return "(the arguments)";
  let node: unknown = args;
  return segments
    .map((segment) => {
      const key = decodeSegment(segment);
      const shown = Array.isArray(node) ? /^\d+$/.test(key) : named.has(key);
      node =
        typeof node === "object" && node !== null
          ? (node as Record<string, unknown>)[key]
          : undefined;
      return shown ? key : "<key>";
    })
    .join(".");
}

function decodeSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Left as it is; it is shown only if the schema names it.
  }
  return decoded.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** The root keywords of a schema whose `properties` and `required` give every name a tool takes. */
const PLAIN_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "$defs",
  "definitions",
  "type",
  "title",
  "description",
  "default",
  "examples",
  "properties",
  "required",
  "additionalProperties",
]);

/**
 * The argument names a tool takes (NIC-2505), or undefined when its schema allows others, names
 * none, or has a root keyword that could do either, such as `anyOf` or `patternProperties`.
 */
function namesTaken(schema: Readonly<Record<string, unknown>>): ReadonlySet<string> | undefined {
  const { properties, required, additionalProperties } = schema;
  if (!isObject(properties)) return undefined;
  if (additionalProperties !== undefined && additionalProperties !== false) return undefined;
  if (!Object.keys(schema).every((keyword) => PLAIN_KEYWORDS.has(keyword))) return undefined;
  const needed = Array.isArray(required)
    ? required.filter((name): name is string => typeof name === "string")
    : [];
  const names = new Set([...Object.keys(properties), ...needed]);
  // The MCP SDK lists empty `properties` for an input it can't describe, such as a union.
  return names.size === 0 ? undefined : names;
}

/** Every property name declared anywhere in the schema. */
function declaredNames(schema: unknown): Set<string> {
  const names = new Set<string>();
  const seen = new Set<unknown>();
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const record = node as Record<string, unknown>;
    const properties = record.properties;
    if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
      for (const name of Object.keys(properties)) names.add(name);
    }
    for (const value of Object.values(record)) walk(value);
  };
  walk(schema);
  return names;
}

function sameRun(stored: RunToken, given: RunToken): boolean {
  return (
    stored.runId === given.runId &&
    stored.expiresAt === given.expiresAt &&
    stored.principal.personId === given.principal.personId &&
    stored.principal.chat.platform === given.principal.chat.platform &&
    stored.principal.chat.workspaceId === given.principal.chat.workspaceId &&
    stored.principal.chat.userId === given.principal.chat.userId &&
    stored.allowedTools.length === given.allowedTools.length &&
    stored.allowedTools.every((tool, index) => given.allowedTools[index] === tool) &&
    stored.place?.channelId === given.place?.channelId &&
    stored.place?.threadId === given.place?.threadId
  );
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/** A code that reads as a name, such as `ECONNREFUSED`, not text from an answer. */
const CODE_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Postgres's codes, such as `53300` (too many connections). Each holds a digit; `EPIPE` doesn't. */
const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/;

/**
 * An error's `name` (its class name when the class sets one; the MCP transport's errors don't, so
 * they read "Error"), with its numeric `status` and its `code` when it has them, never its message.
 * The MCP transport puts a failed request's HTTP status in `code`. A string code is kept only when
 * it reads as a name. Node's fetch puts a network failure's code, such as `ECONNREFUSED`, on its
 * `cause`, logged as `cause` (NIC-1679). A Postgres error has its code as `sqlState`.
 */
export function errorKind(error: unknown): Readonly<Record<string, unknown>> {
  if (typeof error !== "object" || error === null) return { error: typeof error };
  const { status, code, cause } = error as { status?: unknown; code?: unknown; cause?: unknown };
  const causeCode =
    typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  // On the error, or its cause: the query builder wraps the driver's error.
  const sqlState = [code, causeCode].find((one) => typeof one === "string" && SQLSTATE.test(one));
  return {
    error: error instanceof Error ? error.name : "unknown",
    ...(typeof status === "number" ? { status } : {}),
    ...(isCode(code) ? { code } : {}),
    ...(typeof causeCode === "string" && CODE_NAME.test(causeCode) ? { cause: causeCode } : {}),
    ...(sqlState === undefined ? {} : { sqlState }),
  };
}

function isCode(code: unknown): code is number | string {
  return typeof code === "number" || (typeof code === "string" && CODE_NAME.test(code));
}
