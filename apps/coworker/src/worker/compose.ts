import type { Principal, TurnJob } from "../contracts/index.js";
import type pg from "pg";

import type { AudienceSource } from "../audience/index.js";
import { admit, refuseUnsupportedInstall } from "../chat/index.js";
import {
  createActionResultSender,
  createApprovalCardSender,
  createEarlierFinder,
  createFailedLook,
  tellAlone,
  createLeftoverFinder,
  createSlackCall,
  createSlackNames,
  createSlackPoster,
  createSlackThreadReader,
  createSlackUsers,
  createThreadOutcomePoster,
  type FailedLook,
  isOutage,
  slackAsker,
  slackHome,
  rateLimitMs,
  UnsupportedInstallError,
  slackChannel,
  slackMembers,
  slackProfile,
  NAME_TIMEOUT_MS,
  type SlackCall,
  type SlackDirectory,
  type SlackUser,
  type SlackNames,
} from "../chat/slack/index.js";
import {
  createAuditLog,
  createGateway,
  createRunStore,
  EXCLUDED_TOOLS,
  personalSources,
  teamSources,
  teamWriters,
  turnIdFor,
  type PersonalSourceConfig,
  type TeamSourceConfig,
  type WriteAllowance,
} from "../gateway/index.js";
import {
  changeStandings,
  createActionRuns,
  createActionUndos,
  createPendingActionStore,
  runApprovedActions,
  undoToolOf,
} from "../approvals/index.js";
import {
  createGrantStore,
  createSourceClientStore,
  freshGrants,
  refreshGrant,
  refusableGrants,
  unconnectedSources,
  type RefusableGrantLookup,
} from "../grants/index.js";
import {
  createPersonStore,
  personFor,
  resolvePrincipal,
  type IdentitySource,
} from "../identity/index.js";
import { STOPPED_NOTICE, type Pricing, type TurnCaps } from "../loop/index.js";
import {
  readMonthSpend,
  createClient,
  createModel,
  createSpendBudget,
  type MessagesClient,
  type ModelProvider,
  type ModelSettings,
} from "../model/index.js";
import { METRIC_NAMES, type MetricSink } from "../metrics/index.js";
import {
  createRoutineStore,
  createRoutineThreadReader,
  CHANNEL_SHARED_REASON,
  CREATOR_REFUSED_REASON,
  routineRequest,
  routineThreadStart,
  type RoutineStore,
} from "../routines/index.js";
import { createChannelPauses, createPauseSwitch, createWritesSwitch } from "../pause/index.js";
import { createDecide } from "../policy/index.js";
import { createPrivacyNotice } from "../privacy/index.js";
import {
  createThreadOutcomePost,
  failedReply,
  noticeReply,
  tellAskerPatiently,
  tellAskerThenThread,
} from "../reply/index.js";
import {
  createTurnQueue,
  type MayReplace,
  type OwedNotice,
  type QueueOptions,
  type RunJob,
  type TurnQueue,
} from "../queue/index.js";
import type { SlackReply } from "../links/index.js";
import {
  CHECK_DM_NOTICE,
  channelRefused,
  CHECK_DM_OR_ASK_NOTICE,
  CRASHED_NOTICE,
  REST_LOST_LATER_NOTICE,
  type ChatPoster,
  runChatTurn,
  type DriveOptions,
  type RunTurn,
  type ThreadReader,
  type TurnDeps,
  type TurnLeases,
  type TurnResult,
  unansweredNotice,
} from "../turn/index.js";
import { createSpendAlert } from "./alerts.js";
import { type Asker, askedOn, withAsked } from "./asked-at.js";
import { withHeldChanges } from "./held-changes.js";

/** Everything the worker needs to run turns, apart from the database pool. */
export interface WorkerSettings {
  readonly slack: {
    readonly botToken: string;
    /** The coworker's own bot user id. */
    readonly botUserId: string;
    /** The time limit for one Slack request, in milliseconds. */
    readonly timeoutMs: number;
    /** How long a `users.info` answer is kept, in milliseconds. */
    readonly usersMaxAgeMs: number;
    readonly maxThreadMessages: number;
    readonly maxMessageChars: number;
    readonly maxQuestionChars: number;
  };
  readonly model: {
    readonly provider: ModelProvider;
    readonly settings: ModelSettings;
    readonly pricing: Pricing;
  };
  /** The team's tool sources, each on the team's token. */
  readonly sources: readonly TeamSourceConfig[];
  /** Custom sources, each read with the asker's own grant (NIC-1871). */
  readonly personalSources: readonly PersonalSourceConfig[];
  /** Seals the grants (`grantKeyFrom`). Needed when there are custom sources. */
  readonly grantKey: Buffer | undefined;
  /** The gateway names (`<source>__<tool>`) every run may call: the curated list. */
  readonly allowedTools: readonly string[];
  /**
   * The write tools and who may ask for each, and how long a held write waits for approval
   * (`coworker.writes`, NIC-1890). An empty `allow` turns writes off. `undoMinutes` is how long a
   * write whose entry names an `undo` tool may be undone after it runs (NIC-1909), and
   * `perPersonPerSourcePerHour` the most writes held for one person and source in an hour
   * (NIC-1915).
   */
  readonly writes: {
    readonly allow: readonly WriteAllowance[];
    readonly approvalMinutes: number;
    readonly undoMinutes: number;
    readonly perPersonPerSourcePerHour: number;
  };
  /** Hosts a reply may link to (`createDecide`). */
  readonly linkHosts: readonly string[];
  /** The organisation's spend cap for a calendar month (UTC), in US dollars. */
  readonly monthlyCapUsd: number;
  /** The Slack channel id spend alerts are posted to. Unset, they are only logged. */
  readonly alertChannel?: string | undefined;
  /** How long audit rows are kept, in days (`coworker.auditRetentionDays`), for the privacy notice. */
  readonly auditRetentionDays: number;
  readonly system: string;
  readonly caps: TurnCaps;
  readonly maxToolResultChars: number;
  readonly previewIntervalMs: number;
  readonly previewSettleMs: number;
  readonly queue: QueueOptions;
  /**
   * The time between a running turn's heartbeats, in milliseconds: less than a third of the
   * queue's lease. The worker counts the lease from `queue.leaseSeconds`, so the two can't differ.
   */
  readonly heartbeatMs: number;
}

/** Test seams: the parts that would reach Slack or the model provider, and where metrics go. */
export interface ComposeOverrides {
  readonly slackCall?: SlackCall;
  /** `workerNames` made once for the process, so its limit and the names it keeps outlive a wake-up. */
  readonly names?: SlackNames;
  /** `workerUsers` made once for the process, so what one question read serves the next (NIC-2438). */
  readonly users?: SlackDirectory;
  readonly modelClient?: MessagesClient;
  /** Where each answered turn's reply time and length go (NIC-1669). None without it. */
  readonly metrics?: MetricSink;
  readonly now?: () => number;
}

/**
 * How many people's names one worker process reads in a minute. Up to four may answer at once, so
 * this keeps them all to a small part of the `users.info` calls the access checks use too.
 */
const NAMES_PER_MINUTE = 5;
/** The same for channels: Slack allows about half as many `conversations.info` calls. */
const CHANNEL_NAMES_PER_MINUTE = 2;

/** Reads the names of the people in a thread (NIC-2381) and of its channels (NIC-2677). */
export function workerNames(settings: WorkerSettings, slackCall?: SlackCall): SlackNames {
  const call =
    slackCall ?? createSlackCall({ token: settings.slack.botToken, timeoutMs: NAME_TIMEOUT_MS });
  return createSlackNames(call, Date.now, {
    peoplePerMinute: NAMES_PER_MINUTE,
    channelsPerMinute: CHANNEL_NAMES_PER_MINUTE,
    firstMatters: true,
  });
}

/** Reads Slack's users for the access checks, keeping each for the settings' `usersMaxAgeMs`. */
export function workerUsers(settings: WorkerSettings, slackCall?: SlackCall): SlackDirectory {
  const call =
    slackCall ??
    createSlackCall({ token: settings.slack.botToken, timeoutMs: settings.slack.timeoutMs });
  return createSlackUsers(call, { maxAgeMs: settings.slack.usersMaxAgeMs });
}

/** What a worker wake-up uses: the queue and how to run one turn. */
export interface ComposedWorker {
  readonly leases: TurnLeases;
  readonly run: RunTurn;
  readonly drive: DriveOptions;
  readonly turnDeps: TurnDeps;
  /**
   * What a fresh wake-up could act on now, for whether it is worth sending (NIC-1680): due turns,
   * crashed turns whose lease has run out (`startable`), and 1 when approved writes wait (NIC-2130).
   */
  readonly startableWork: () => Promise<number>;
  /** Resolves once what earlier looks for turns still send is out (NIC-2321). */
  readonly settled: () => Promise<void>;
  /**
   * Runs the approved writes waiting to run, while `remainingMs` leaves time for one more
   * (`runApprovedActions`, NIC-1899), and returns how many it ran. `wakeAgain` sends a fresh
   * wake-up when it runs out of time with writes still waiting (NIC-1907). `finishMs` is the time
   * left to post what became of a write this worker ran, when it stops and starts no other
   * (NIC-2269).
   */
  readonly approvedActions: (
    remainingMs: () => number,
    wakeAgain?: () => Promise<void>,
    finishMs?: () => number,
  ) => Promise<number>;
}

/**
 * Builds the worker's turn from its settings (NIC-1419, NIC-1423): Slack for the asker, the thread,
 * the audience and posting; the people list for identity; the tool gateway over the team's sources
 * with the excluded tools left out; the model; the spend cap and its alerts; the turn queue; and the
 * privacy notice a person gets after its first posted outcome for them (NIC-1697). Nothing connects
 * until a turn runs.
 *
 * Custom sources are read with the asker's own grant, from the grant store (NIC-1871): someone who
 * hasn't connected one is offered none of its tools. A grant about to expire is refreshed first
 * (`freshGrants`); one the source won't refresh counts as not connected, and so does one whose
 * access token the source answered with 401 (`refusableGrants`, NIC-1881). Each turn tells the model
 * which custom sources the asker can't read, so it can tell them to run `/coworker connect`.
 *
 * Throws a RangeError when a turn's cost cap is more than the monthly cap, which would refuse
 * every turn, when `heartbeatMs` isn't under a third of the queue's lease, or when there are
 * custom sources and no grant key.
 *
 * The audience's `readable` reads nothing for now: every tool result is labelled for the asker
 * alone (`askerOnly`), so no label names a resource, and a resource no one is known to read goes
 * by DM.
 */
export function composeWorker(
  pool: pg.Pool,
  settings: WorkerSettings,
  overrides: ComposeOverrides = {},
): ComposedWorker {
  if (!(settings.caps.maxCostUsd <= settings.monthlyCapUsd)) {
    throw new RangeError("caps.maxCostUsd must be no more than monthlyCapUsd");
  }
  const drive: DriveOptions = {
    heartbeatMs: settings.heartbeatMs,
    leaseMs: settings.queue.leaseSeconds * 1000,
  };
  if (!(drive.heartbeatMs > 0 && drive.heartbeatMs * 3 < drive.leaseMs)) {
    throw new RangeError("heartbeatMs must be more than 0 and less than a third of the lease");
  }
  const call =
    overrides.slackCall ??
    createSlackCall({ token: settings.slack.botToken, timeoutMs: settings.slack.timeoutMs });
  const users = overrides.users ?? workerUsers(settings, call);
  const readChannel = slackChannel(call);
  const channelPauses = createChannelPauses(pool);
  // The channel as Slack shows it now, whether the coworker is paused there (one made public after
  // it was asked there while private and on is paused from this question, NIC-1673, NIC-1688), and
  // whether an admin turned it on there (NIC-1687).
  const channelState = async (channelId: string) => {
    const channel = await readChannel(channelId);
    return {
      shared: channel.shared,
      ...(await channelPauses.observe(channelId, channel.visibility)),
    };
  };
  const people = createPersonStore(pool);

  const identity: IdentitySource = {
    profile: slackProfile(users),
    personByEmail: (email) => people.personByEmail(email),
  };
  const audience: AudienceSource = {
    members: slackMembers(call, users, { botUserId: settings.slack.botUserId }),
    // From the bulk list in a large channel (NIC-2062), unlike the asker, who is read alone.
    personFor: (account) =>
      personFor({ ...identity, profile: slackProfile(users.members) }, account),
    readable: async () => [],
  };

  const runs = createRunStore(pool, { allowedTools: settings.allowedTools });
  const sources = teamSources(settings.sources);
  let grants: RefusableGrantLookup | undefined;
  if (settings.personalSources.length > 0) {
    if (settings.grantKey === undefined) {
      throw new RangeError("custom sources need a grant key");
    }
    // A grant about to expire is refreshed with the client the connect pages registered.
    const servers = new Map(settings.personalSources.map((source) => [source.name, source.url]));
    // A grant whose access token the source answered with 401 counts as missing (NIC-1881).
    grants = refusableGrants(
      freshGrants({
        grants: createGrantStore(pool, settings.grantKey, servers),
        clients: createSourceClientStore(pool, settings.grantKey),
        servers,
        refresh: (client, grant, at) => refreshGrant(client, grant, at),
        now: () => new Date((overrides.now ?? Date.now)()),
      }),
    );
    sources.push(...personalSources(settings.personalSources, grants));
  }
  const decide = createDecide({ linkHosts: settings.linkHosts });
  // An admin's `/coworker writes off` stops writes at the gateway and before a run (NIC-1900).
  const writesSwitch = createWritesSwitch(pool);
  const writesOff = (source: string) => writesSwitch.offFor(source);
  // A write a person listed in `writes` asks for is held for their approval, never run (NIC-1890),
  // and its approval card goes to them by DM (NIC-1895).
  const gateway = createGateway({
    sources,
    runs,
    audit: createAuditLog(pool),
    excluded: EXCLUDED_TOOLS,
    writes: {
      allow: settings.writes.allow,
      decide,
      actions: createPendingActionStore(pool),
      approvalMinutes: settings.writes.approvalMinutes,
      perPersonPerSourcePerHour: settings.writes.perPersonPerSourcePerHour,
      announce: createApprovalCardSender(call),
      writesOff,
    },
  });
  const spend = createSpendBudget(pool, { capUsd: settings.monthlyCapUsd });
  const model = createModel(
    overrides.modelClient ?? createClient(settings.model.provider),
    settings.model.settings,
  );

  const pause = createPauseSwitch(pool);
  const poster = createSlackPoster(call);
  const privacyNotice = createPrivacyNotice(pool, poster, {
    auditRetentionDays: settings.auditRetentionDays,
  });
  const routineStore = createRoutineStore(pool);
  /** The askers admission read on this wake-up, for their name and time zone only. */
  const admitted = new Map<string, SlackUser>();
  // A routine's run reads its prompt from the routine store (NIC-1959), and so does a reply in
  // its thread, before the run's answer (NIC-1960). Each ends with who asked and when: a run by its
  // creator, in its routine's time zone (NIC-2229), a question in the asker's.
  const askerOf = async (job: Parameters<ThreadReader["read"]>[0]): Promise<Asker> => {
    // Without the name, a routine still has its zone, and a question is still answered.
    // Slack's limit may refuse it now, so what admission read serves too (NIC-2438).
    const user = await users.get(job.userId).catch(() => admitted.get(job.userId));
    if (job.kind !== "routine") return { name: user?.name, timeZone: user?.timeZone };
    const id = Number(job.routineId);
    const routine = await routineStore.get(job.platform, job.workspaceId, id);
    return { name: user?.name, timeZone: routine?.timeZone };
  };
  /** The turn whose answer by DM started the thread a job is in, kept as the thread is read. */
  const answered = new WeakMap<TurnJob, string>();
  // A question in the asker's DM then says what became of the changes held earlier there (NIC-2588),
  // or by the question that the thread's first message answers (NIC-2633).
  // Not the turn's own, held by an earlier try: the gateway tells it of those.
  const heldChanges = (job: TurnJob) =>
    changeStandings(
      pool,
      { platform: job.platform, workspaceId: job.workspaceId, userId: job.userId },
      { channelId: job.channelId, threadId: job.threadId },
      new Date((overrides.now ?? Date.now)()),
      turnIdFor(job.platform, job.workspaceId, job.channelId, job.messageId),
      answered.get(job),
    );
  const threadReader = (retry: boolean) =>
    withHeldChanges(
      withAsked(
        createRoutineThreadReader(
          routineStore,
          createSlackThreadReader(call, {
            botUserId: settings.slack.botUserId,
            maxMessages: settings.slack.maxThreadMessages,
            maxMessageChars: settings.slack.maxMessageChars,
            maxQuestionChars: settings.slack.maxQuestionChars,
            retry,
            threadStart: routineThreadStart(routineStore),
            askedOn: askedOn(askerOf),
            underAnswer: (job, turnId) => answered.set(job, turnId),
          }),
        ),
        askerOf,
        {
          botUserId: settings.slack.botUserId,
          names: overrides.names ?? workerNames(settings, overrides.slackCall),
        },
      ),
      heldChanges,
    );
  const turnDeps: TurnDeps = {
    rateLimitMs,
    paused: async () => (await pause.state()) !== undefined,
    // Askers are compared with the workspace the coworker is installed in, not the event's, which
    // can name another workspace in Slack Connect. A failed check is logged, and the turn fails;
    // an install the coworker doesn't support is refused with a reply that says so (NIC-1681).
    admission: async (job) => {
      try {
        const [home, asker, channel] = await Promise.all([
          slackHome(users, settings.slack.botUserId),
          slackAsker(users, job.userId),
          channelState(job.channelId),
        ]);
        const read = await users.get(job.userId).catch(() => undefined);
        if (read !== undefined) admitted.set(job.userId, read);
        return admit(home, asker, channel);
      } catch (error) {
        console.error(
          "coworker: the admission check failed",
          error instanceof Error ? error.message : String(error),
        );
        if (error instanceof UnsupportedInstallError) return refuseUnsupportedInstall();
        throw error;
      }
    },
    identity,
    audience,
    thread: threadReader(false),
    // The webhook request that started a routine's run, when its admin lets it read them (NIC-1980).
    attached: routineRequest(routineStore),
    poster,
    runs,
    gateway,
    model,
    decide,
    spend,
    spendAlert: createSpendAlert(call, {
      channel: settings.alertChannel,
      capUsd: settings.monthlyCapUsd,
      offerAgain: (percents) => spend.offerAgain(percents),
      metrics: overrides.metrics,
    }),
    system: settings.system,
    unanswered: (token) => gateway.unanswered(token),
    // The model is told which custom sources the asker can't read, so it can say how to connect. One
    // with no allowed tool is left out: connecting it wouldn't help (NIC-2425).
    ...(grants === undefined
      ? {}
      : {
          unconnected: (principal: Principal) =>
            unconnectedSources(
              grants,
              principal,
              settings.personalSources
                .map((source) => source.name)
                .filter((name) =>
                  settings.allowedTools.some((tool) => tool.startsWith(`${name}__`)),
                ),
            ),
        }),
    caps: settings.caps,
    pricing: settings.model.pricing,
    maxReplyTokens: settings.model.settings.maxTokens,
    maxToolResultChars: settings.maxToolResultChars,
    previewIntervalMs: settings.previewIntervalMs,
    previewSettleMs: settings.previewSettleMs,
  };

  const now = overrides.now ?? Date.now;
  // An approved write runs with the rules deployed now, on its source's write token, and its asker
  // is told how it ended by DM (NIC-1899). The asker is checked as a turn's asker is: in the
  // workspace the coworker is installed in, not a guest, and still the same person.
  const actionRuns = createActionRuns(pool);
  const writers = teamWriters(settings.sources);
  // A write whose entry names an undo tool gets an Undo button, while it may be undone (NIC-1912).
  const undos = createActionUndos(pool);
  const undoTool = undoToolOf(settings.writes.allow);
  const tellAsker = createActionResultSender(call, async (action) => {
    const offer = await undos.offer(action.id, undoTool, settings.writes.undoMinutes);
    // An undo tried again can end after its write's time.
    return offer !== undefined && offer.until.getTime() > now() ? offer : undefined;
  });
  // The thread it was asked in gets one line too, with no arguments, where a turn would be
  // admitted now, everyone in the thread is staff of the workspace, and someone besides the asker
  // can read it (NIC-1896).
  const postInThread = createThreadOutcomePost({
    admitted: async (action, place) => {
      if ((await pause.state()) !== undefined) return false;
      const [home, asker, channel] = await Promise.all([
        slackHome(users, settings.slack.botUserId),
        slackAsker(users, action.principal.chat.userId),
        channelState(place.channelId),
      ]);
      return admit(home, asker, channel).admit;
    },
    audience,
    decide,
    post: createThreadOutcomePoster(call),
  });
  const approvedActions = (
    remainingMs: () => number,
    wakeAgain?: () => Promise<void>,
    finishMs = remainingMs,
  ) =>
    runApprovedActions({
      runs: actionRuns,
      runner: {
        allow: settings.writes.allow,
        allowedTools: settings.allowedTools,
        resolve: (account) => resolvePrincipal(identity, account),
        admitted: async (account) => {
          const [home, asker] = await Promise.all([
            slackHome(users, settings.slack.botUserId),
            slackAsker(users, account.userId),
          ]);
          return (
            account.platform === home.platform &&
            account.workspaceId === home.workspaceId &&
            asker.account.workspaceId === home.workspaceId &&
            !asker.guest
          );
        },
        paused: async () => (await pause.state()) !== undefined,
        writesOff,
        writers,
        rateLimitMs,
      },
      tell: (action, outcome, when) => {
        const leftMs = when === "abandoned" ? remainingMs : finishMs;
        const send = async (ended: typeof action, how: typeof outcome) => {
          await tellAsker(ended, how, when === "again");
          // Before the thread's line, which can take long.
          await actionRuns.told(ended).catch((error: unknown) => {
            console.warn("coworker: couldn't record that an asker was told how a write ended", {
              actionId: ended.id,
              error: error instanceof Error ? error.name : typeof error,
            });
          });
        };
        const tellPatiently = tellAskerPatiently(send, rateLimitMs, leftMs);
        const line = (ended: typeof action, { state }: typeof outcome) =>
          postInThread(ended, { state, again: when === "again" });
        return tellAskerThenThread(tellPatiently, line, leftMs)(action, outcome);
      },
      now: () => new Date(now()),
      remainingMs,
      ...(wakeAgain === undefined ? {} : { wakeAgain }),
    });

  const queue = createTurnQueue(pool, settings.queue);
  /**
   * Which follow-ups may stop their asker's running turn (NIC-2322): none while the kill switch is
   * on, in a channel the coworker is off or paused in, or when the month's cap has no room for one
   * more turn beside the running one. Those wait, so the running answer finishes. When this can't
   * be read, a follow-up replaces the running turn as usual.
   */
  const mayReplace = async (): Promise<MayReplace> => {
    try {
      const [paused, off, spentUsd] = await Promise.all([
        pause.state(),
        channelPauses.offIn(),
        readMonthSpend(pool),
      ]);
      const room = spentUsd + settings.caps.maxCostUsd <= settings.monthlyCapUsd;
      return (job) => paused === undefined && room && !off.has(job.channelId);
    } catch (error) {
      console.warn("coworker: couldn't read whether a follow-up may replace a running turn", {
        message: error instanceof Error ? error.message : String(error),
      });
      return () => true;
    }
  };
  const findLeftover = createLeftoverFinder(call, settings.slack.botUserId);
  const findEarlier = createEarlierFinder(call, settings.slack.botUserId);
  /** The working messages crashed workers left for a question; none when they can't be read. */
  const leftover: Leftover = async (job) => {
    try {
      return await findLeftover(job);
    } catch (error) {
      console.warn("coworker: couldn't look for a crashed turn's message", errorText(error));
      return [];
    }
  };
  const metrics = overrides.metrics;
  /**
   * The jobs of this worker's starts that failed. Each counts once the queue has the turn as done:
   * one it can't be told about runs again, and may be answered then.
   */
  const failedJobs = new WeakSet<RunJob>();
  /** Counts turns that failed for good, whether or not their asker could be told (NIC-2513). */
  const countFailed = (turns: number): void => {
    if (turns > 0) metrics?.({ [METRIC_NAMES.failedTurns]: { value: turns, unit: "Count" } });
  };
  /** Whether Slack may take the same request later. */
  const passing = (error: unknown) => isOutage(error) || rateLimitMs(error) !== undefined;
  /** Its own, so that waiting out Slack's rate limit for these takes nothing from an answer's wait. */
  const notices = createSlackPoster(call);
  const lookFailed = createFailedLook(call, settings.slack.botUserId);
  /** Where writes are on, the turn may have made or held a change before it ended (NIC-2621). */
  const whereWrites = (notice: string, more: string) =>
    settings.writes.allow.length > 0 ? `${notice}\n\n${more}` : notice;
  const failedNotice = whereWrites(CRASHED_NOTICE, CHECK_DM_OR_ASK_NOTICE);
  const restLostNotice = whereWrites(REST_LOST_LATER_NOTICE, CHECK_DM_NOTICE);
  const stoppedNotice = whereWrites(STOPPED_NOTICE, CHECK_DM_NOTICE);
  /** Tells the asker of a failed turn, or of an answer that may miss a part. False when that failed, and a later look tries again (NIC-2599). */
  const tellFailed = async ({ id, job, restLost = false }: OwedNotice): Promise<boolean> => {
    try {
      const notice = failedReply(job, restLost ? restLostNotice : failedNotice, restLost);
      const look = (asked: TurnJob) => lookFailed(asked, restLost);
      await tellCrashed(notices, job, notice, look, passing, {
        anew: restLost,
        ...(restLost ? {} : { dm: unansweredNotice(job, settings.writes.allow.length > 0) }),
      });
      await queue.noticed(id);
      return true;
    } catch (error) {
      console.error(
        "coworker: couldn't say that a question failed or lost part of its answer, so trying again in a few minutes",
        errorText(error),
      );
      return false;
    }
  };
  /**
   * One at a time, since an outage may have failed many in one channel. Ends at the first that
   * fails, so slow failures don't add up to more time than the worker has: a later look returns the rest.
   */
  const tellAllFailed = async (owed: readonly OwedNotice[]): Promise<void> => {
    for (const one of owed) {
      if (!(await tellFailed(one))) return;
    }
  };
  /** What earlier looks for turns still send or read; it never rejects. */
  let pending: Promise<unknown> = Promise.resolve();
  return {
    leases: {
      // Each time the worker looks for turns, it writes how many wait and for how long (NIC-1669).
      schedule: async () => {
        const result = await queue.schedule(await mayReplace());
        // Out of attempts, by a crash or by failing. The dead-letter queue can miss these: it counts
        // a message's receives, and a turn's tries may be spread over several messages.
        countFailed(result.crashed.length);
        pending = Promise.all([
          pending,
          metrics === undefined ? undefined : writeQueueDepth(queue, metrics),
          tellAllFailed(result.owed),
          ...result.abandoned.map((abandoned) =>
            tellStopped(poster, abandoned, stoppedNotice, leftover),
          ),
          ...result.nowWaiting.map((waiting) => tellOnce(call, waiting, WAITING_TEXT)),
          ...result.notAsker.map((stop) => tellOnce(call, stop, NOT_ASKER_TEXT)),
        ]);
        // Not awaited when turns started, so a slow call never delays them; each catches its errors.
        // Awaited when none did, since the worker may then return, and Lambda freeze, before an
        // unawaited call finishes (NIC-1677).
        if (result.started.length === 0) await pending;
        return result;
      },
      heartbeat: (turn) => queue.heartbeat(turn),
      finish: async (turn, restUntold) => {
        const finished = await queue.finish(turn, restUntold);
        if (finished && failedJobs.has(turn.job)) countFailed(1);
        return finished;
      },
      fail: async (turn, told, final) => {
        const failed = await queue.fail(turn, told, final);
        // Marked failed at once, so no later look returns it in `crashed`.
        if (failed && told && turn.attempt >= settings.queue.maxAttempts) countFailed(1);
        return failed;
      },
    },
    run: async (job, interrupt, attempt) => {
      const startedAt = now();
      const retry = attempt > 1;
      /** On a retry with another attempt left, an outage, or a rate limit too long to wait out, puts the turn off rather than hide what is left. */
      const lookFirst = async (left: TurnJob) => {
        try {
          return await findEarlier(left);
        } catch (error) {
          if (passing(error) && retry && attempt < settings.queue.maxAttempts) throw error;
          console.warn("coworker: couldn't look for a crashed turn's message", errorText(error));
          return [];
        }
      };
      const result = await runChatTurn(
        job,
        {
          ...turnDeps,
          leftover: lookFirst,
          ...(retry ? { thread: threadReader(true), retry } : {}),
        },
        interrupt,
      );
      if (countsAsFailed(result)) failedJobs.add(job);
      // The turn has posted its reply and settled its spend (NIC-1669).
      if (countsAsReply(result)) {
        const at = now();
        overrides.metrics?.({
          [METRIC_NAMES.replySeconds]: {
            value: (at - Date.parse(job.receivedAt)) / 1000,
            unit: "Seconds",
          },
          [METRIC_NAMES.turnSeconds]: { value: (at - startedAt) / 1000, unit: "Seconds" },
        });
      }
      // The first time the coworker has worked on a person's question and posted the outcome
      // (`answered`: its answer, a note that it couldn't finish, a model error among them, or that it
      // can't share the answer here or by DM), it also sends them the privacy notice (NIC-1697). A
      // refusal before it starts (paused, not admitted, not an allowed asker, over the cap), or a
      // failure of its own before an outcome is posted (`failed`, `gave-up`), sends none. A failure
      // to send is logged and doesn't change the turn's result. Its Slack calls come out of the
      // worker's `FINISH_MS`.
      await pauseRefusedRoutine(job, result, routineStore);
      if (result.kind === "answered") {
        await privacyNotice
          .sendOnce({ platform: job.platform, workspaceId: job.workspaceId, userId: job.userId })
          .catch((error: unknown) => {
            console.error(
              "coworker: couldn't send the privacy notice",
              error instanceof Error ? error.message : String(error),
            );
          });
      }
      return result;
    },
    drive,
    turnDeps,
    startableWork: async () => {
      const [turns, writes] = await Promise.all([queue.startable(), actionRuns.waiting()]);
      return turns + (writes ? 1 : 0);
    },
    approvedActions,
    settled: async () => {
      await pending;
    },
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Finds the working messages crashed workers left, oldest first. */
type Leftover = (job: TurnJob) => Promise<readonly string[]>;

/**
 * Writes a notice over the first of these messages that takes it, and deletes the others, whose stop
 * button does nothing now. All of them when the thread has the notice already (`written`). Resolves
 * with whether the notice was written. Never throws.
 */
async function endWith(
  poster: ChatPoster,
  job: RunJob,
  messages: readonly string[],
  notice: SlackReply,
  written = false,
): Promise<boolean> {
  for (const message of messages) {
    try {
      if (written) {
        await poster.remove(job.channelId, message);
      } else {
        await poster.update(job.channelId, message, notice);
        written = true;
      }
    } catch (error) {
      console.warn("coworker: couldn't end a crashed worker's message", errorText(error));
      const other = written
        ? poster.update(job.channelId, message, notice)
        : poster.remove(job.channelId, message);
      await other.catch(() => undefined);
    }
  }
  return written;
}

/** Ends the working message of a turn its asker stopped or replaced after its worker crashed (NIC-2321). */
async function tellStopped(
  poster: ChatPoster,
  job: RunJob,
  text: string,
  leftover: Leftover,
): Promise<void> {
  await endWith(poster, job, await leftover(job), noticeReply(text));
}

/**
 * Posts the notice that the turn stopped, when its worker crashed on its last attempt (NIC-2186):
 * in place of the working message it left, or as a new message (always with `anew`, for an answer that stands below the working message), unless it says so already. When the
 * channel takes no post from the coworker, sends the asker `dm` instead (NIC-2703). Throws a failure that may pass,
 * and logs any other.
 */
async function tellCrashed(
  poster: ChatPoster,
  job: RunJob,
  notice: SlackReply,
  look: (job: TurnJob) => Promise<FailedLook>,
  passing: (error: unknown) => boolean,
  { anew, dm }: { readonly anew: boolean; readonly dm?: string | undefined },
): Promise<void> {
  const { left, told } = await look(job).catch((error: unknown) => {
    if (passing(error)) throw error;
    console.warn("coworker: couldn't look for a crashed turn's message", errorText(error));
    return { left: [], told: false };
  });
  const written = await endWith(poster, job, left, notice, told || anew);
  if (told || (written && !anew)) return;
  try {
    await poster
      .post({ channelId: job.channelId, threadId: job.threadId }, notice)
      .catch(async (refused: unknown) => {
        if (dm === undefined || !channelRefused(refused) || job.channelId.startsWith("D")) {
          throw refused;
        }
        const { platform, workspaceId, userId } = job;
        await poster.dm({ platform, workspaceId, userId }, [noticeReply(dm)]);
      });
  } catch (error) {
    if (passing(error)) throw error;
    console.error(
      "coworker: couldn't say that a question's worker crashed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** What an asker is told, alone, when their question has to wait for others (NIC-2355). */
export const WAITING_TEXT =
  "I got your question. I'm still working on others, and I'll start on yours as soon as I can.";

/** What someone who pressed Stop on another person's answer is told, alone (NIC-2640). */
export const NOT_ASKER_TEXT =
  "I didn't stop this answer: only the person who asked for it can, or for a routine, the admin who added it.";

/**
 * Tells the person who sent `job`, alone, that their question waits (NIC-2355) or that their Stop
 * did nothing. Tried once: a failure is logged.
 */
async function tellOnce(call: SlackCall, job: TurnJob, text: string): Promise<void> {
  try {
    await tellAlone(call, job, text);
  } catch (error) {
    console.warn("coworker: couldn't tell someone about their question or Stop", errorText(error));
  }
}

/**
 * Pauses a routine whose run refused its creator, as an asker or as a guest or an account not in
 * the workspace (NIC-2168), or its channel, as shared with another workspace (NIC-2348), so it
 * doesn't post the refusal at every due time (NIC-1962). An admin turns the coworker on or allows it
 * in a channel, so a refusal for that pauses nothing. The refusal is already in the run's thread; an admin sees the reason
 * in `/coworker routine list`. A pause that fails is logged. Any other job or result is left alone.
 */
export async function pauseRefusedRoutine(
  job: TurnJob,
  result: TurnResult,
  store: Pick<RoutineStore, "pause">,
): Promise<void> {
  if (job.kind !== "routine") return;
  const refused = result.kind === "refused-admission" ? result.reason : undefined;
  let reason: string;
  if (result.kind === "refused-asker" || refused === "guest" || refused === "other-workspace") {
    reason = CREATOR_REFUSED_REASON;
  } else if (refused === "shared-channel") {
    reason = CHANNEL_SHARED_REASON;
  } else return;
  try {
    await store.pause(Number(job.routineId), reason);
  } catch (error) {
    console.error(
      "coworker: couldn't pause a routine whose run was refused",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Whether a turn's times count toward the reply time and turn length metrics (NIC-1669): a model
 * answer, whole or cut off by a cap, delivered to the thread or by DM. Refusals, notices, failed
 * model calls and interrupted turns end quickly without an answer; counting them would make the
 * coworker look fastest when it answers least.
 */
export function countsAsReply(result: TurnResult): boolean {
  if (result.kind !== "answered" || result.delivery === "refused") return false;
  return result.status.kind === "done" || result.status.kind === "capped";
}

/**
 * Whether a turn counts as failed (NIC-2513): its asker was told that something went wrong, or
 * should have been. A refusal, a cap and an interruption are answers of their own.
 */
export function countsAsFailed(result: TurnResult): boolean {
  return (
    result.kind === "failed" || (result.kind === "answered" && result.status.kind === "failed")
  );
}

/** Writes the queue's depth; a failed read is logged, so it never stops the worker. */
async function writeQueueDepth(queue: TurnQueue, metrics: MetricSink): Promise<void> {
  try {
    const depth = await queue.depth();
    metrics({
      [METRIC_NAMES.queuedTurns]: { value: depth.due, unit: "Count" },
      [METRIC_NAMES.oldestQueuedSeconds]: { value: depth.oldestSeconds, unit: "Seconds" },
    });
  } catch (error) {
    console.error(
      "coworker: couldn't read the turn queue's depth",
      error instanceof Error ? error.message : String(error),
    );
  }
}
