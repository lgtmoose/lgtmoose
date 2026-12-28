import { SQSClient } from "@aws-sdk/client-sqs";
import { coworkerSchema } from "@lgtmoose/config";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { z } from "zod";

import {
  ADMIN_ROUTES,
  assembleLive,
  brokenPage,
  cookieKey,
  exchangeCode,
  handleAdmin,
  parseCookies,
  readLiveRows,
  readWriteRows,
  startOfDay,
  type AdminDeps,
  type SlackClient,
} from "./admin/index.js";
import {
  createActionDecisions,
  createActionUndos,
  expireSlackUserActions,
  handleApprovalClick,
  handleUndoClick,
  undoToolOf,
} from "./approvals/index.js";
import {
  createSlackCall,
  createSlackResponder,
  createSlackNames,
  NAME_TIMEOUT_MS,
  createSlackUsers,
  handleSlackCommands,
  handleSlackEvents,
  handleSlackInteractions,
  homeView,
  NO_SOURCES_TEXT,
  peopleCommand,
  publishHome,
  type HomeSources,
  type SignedRequest,
  tellAlone,
  type SlackCommandDeps,
  type SlackHandlerDeps,
  type SlackResponse,
  type SourceConnections,
  slackAppManifest,
} from "./chat/slack/index.js";
import {
  brokenConnectPage,
  CONNECT_ROUTES,
  connectingPerson,
  connectKey,
  connectLink,
  handleConnect,
  LINK_MINUTES,
  type ConnectDeps,
  type Connector,
} from "./connect/index.js";
import type { TurnJob } from "./contracts/index.js";
import {
  awsDeps,
  errorText,
  openDatabase,
  readRequiredSecret,
  type DeployedDeps,
} from "./deployed.js";
import type { PersonRequest, SpendExportRequest } from "./export-lambda.js";
import { createFollowUpStore } from "./followups/index.js";
import {
  createGrantStore,
  deleteSlackUserGrant,
  deleteSlackUserGrants,
  createSourceClientStore,
  finishSignIn,
  grantKeyFrom,
  hasLapsed,
  registerSource,
  withPublishedResource,
  revokeGrant,
  type Grant,
  type SourceClient,
} from "./grants/index.js";
import { createPersonStore } from "./identity/index.js";
import { createSpendBudget, readRoutinesSpend } from "./model/index.js";
import { privacyNoticeText } from "./privacy/index.js";
import {
  announcingSwitch,
  createChannelPauses,
  createPauseSwitch,
  createSwitchAnnouncer,
  createWritesSwitch,
} from "./pause/index.js";
import {
  createRoutineStore,
  createRoutineWebhooks,
  CREATOR_DEACTIVATED_REASON,
  handleRoutineWebhook,
  routineCapUsd,
  routineOfWebhookPath,
  type RoutineWebhookDeps,
  type RoutineWebhooks,
} from "./routines/index.js";
import { CHAT_QUEUE_SEND_TIMEOUT_MS, queueSender } from "./queue-sender.js";
import { createTurnQueue } from "./queue/index.js";
import { logWrongBotUserId, TURN_QUEUE_OPTIONS } from "./worker/index.js";

/** The paths Slack calls, as the stack routes them (`coworker-stack.ts`). */
export const CHAT_ROUTES = {
  slackEvents: "/slack/events",
  slackInteractions: "/slack/interactions",
  slackCommands: "/slack/commands",
} as const;

/** Where the endpoint serves its Slack app manifest (NIC-1691), for a browser, with GET. */
export const MANIFEST_ROUTE = "/slack/manifest";

const HANDLERS: Record<
  string,
  (request: SignedRequest, deps: SlackCommandDeps) => Promise<SlackResponse>
> = {
  [CHAT_ROUTES.slackEvents]: handleSlackEvents,
  [CHAT_ROUTES.slackInteractions]: handleSlackInteractions,
  [CHAT_ROUTES.slackCommands]: handleSlackCommands,
};

/** What an asker is told, alone, when their question couldn't be queued at any of Slack's tries (NIC-2625). */
export const NOT_TAKEN_TEXT =
  "I couldn't take your question just now, so I may not answer it. If there's no answer in a few minutes, ask again.";

/** The part of the chat secret the endpoint reads: the Slack app's signing secret. */
const EndpointSecretSchema = z.object({
  slack: z.object({ signingSecret: z.string().min(1) }),
});

/** The bot token, to tell the alert channel about the kill switch. Optional: without it, logs only. */
const BotTokenSchema = z.object({ slack: z.object({ botToken: z.string().min(1) }) });

/** The bot's own user id, for the home workspace `/coworker connect` checks people against. */
const BotUserSchema = z.object({ slack: z.object({ botUserId: z.string().min(1) }) });

/** How long one Slack request from the chat endpoint may take, within Slack's three seconds. */
export const CONNECT_SLACK_TIMEOUT_MS = 1000;

/**
 * How long telling the alert channel about a pause may take. It keeps a slow post from eating most of
 * Slack's three seconds; it doesn't promise the command answers in time when the database or a
 * signing secret refresh is slow too. The switch has changed by then either way.
 */
export const SWITCH_ANNOUNCE_TIMEOUT_MS = 1500;

/** The Slack app's OAuth client, for the admin page's sign-in. Optional: without it, no page. */
const AdminSecretSchema = z.object({
  slack: z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) }),
});

export interface ChatEndpointDeps extends DeployedDeps {
  /** Sends one message to the turn queue at `queueUrl`, which wakes a worker. */
  sendWake(queueUrl: string): Promise<void>;
  /** Sends one spend export request to the export queue at `queueUrl` (NIC-1635). */
  sendExport(queueUrl: string, body: string): Promise<void>;
  now(): Date;
  /** For the admin page's sign-in with Slack. */
  fetch?: typeof fetch | undefined;
}

/**
 * How long a container uses the signing secret it read before it reads the chat secret again, so
 * a corrected secret takes effect in warm containers too (NIC-1628).
 */
export const SIGNING_SECRET_MAX_AGE_MS = 5 * 60_000;

/**
 * How long a request waits for that read before it uses the secret the container holds, so a slow
 * Secrets Manager can't hold a request past Slack's three seconds.
 */
export const SIGNING_SECRET_READ_WAIT_MS = 1000;

/** The signing secret a container holds, when it read it, and a read again still running. */
interface SigningSecret {
  value: string;
  readAt: number;
  refreshing: Promise<void> | undefined;
}

interface ChatRuntime {
  readonly chatArn: string;
  readonly signingSecret: SigningSecret;
  readonly enqueue: SlackHandlerDeps["enqueue"];
  readonly deactivated: SlackHandlerDeps["deactivated"];
  readonly decideClick: SlackHandlerDeps["decideClick"];
  readonly undoClick: SlackHandlerDeps["undoClick"];
  readonly spendReport: SlackCommandDeps["spendReport"];
  readonly requestSpendExport: SlackCommandDeps["requestSpendExport"];
  readonly requestPersonJob: SlackCommandDeps["requestPersonJob"];
  readonly pauseSwitch: SlackCommandDeps["pauseSwitch"];
  readonly channelPauses: SlackCommandDeps["channelPauses"];
  readonly followUps: SlackCommandDeps["followUps"];
  readonly writes: SlackCommandDeps["writes"];
  readonly routines: SlackCommandDeps["routines"];
  readonly people: SlackCommandDeps["people"];
  /** The routine webhooks' settings (NIC-1973), or undefined when the stack gives no grant key. */
  readonly webhooks:
    | {
        readonly request: Omit<RoutineWebhookDeps, "now">;
        readonly at: (origin: string) => RoutineWebhooks;
      }
    | undefined;
  readonly capUsd: number;
  readonly admins: ReadonlySet<string>;
  /** The admin page's settings, or undefined when the chat secret has no Slack OAuth client. */
  readonly admin: Omit<AdminDeps, "now"> | undefined;
  /** The connect pages' settings (NIC-1871), or undefined when connecting isn't set up. */
  readonly connect: Omit<ConnectDeps, "now"> | undefined;
  /**
   * `/coworker connect` and `/coworker disconnect` for a command sent to `origin`, or undefined
   * when connecting isn't set up. The link goes to the origin Slack sent the command to, the same
   * origin the connect pages build their redirect URLs from.
   */
  readonly connections: ((origin: string) => SourceConnections) | undefined;
  /** Deletes a sign-in to a source `connections` doesn't list (NIC-2149). */
  readonly forgetSignIn: SlackCommandDeps["forgetSignIn"];
  /**
   * Publishes the App Home of whoever opened it, with connect links to `origin` (NIC-1887), or
   * undefined when the chat secret has no bot token.
   */
  readonly home: ((origin: string) => SlackHandlerDeps["homeOpened"]) | undefined;
}

/**
 * The deployed chat endpoint (NIC-1418): Slack's events, interactivity and slash command requests,
 * through the stack's HTTP API. It verifies each request (`handleSlackEvents`,
 * `handleSlackInteractions`, `handleSlackCommands`). A command (`/coworker spend`, NIC-1633) only
 * reads the month's spend and answers, or, for `/coworker spend csv`, puts a request on the export
 * queue (NIC-1635), or, for `/coworker pause` and `/coworker resume`, turns the kill switch on or
 * off (NIC-1661), or, for `/coworker allow`, lifts the pause on a channel made public (NIC-1673), or, for
 * `/coworker on` and `/coworker off`, turns the coworker on or off in a channel (NIC-1687);
 * it queues no turn. A change to the switch, from a command or the admin page, is
 * logged and posted to `coworker.alertChannel` with the chat secret's bot token, waiting at most
 * `SWITCH_ANNOUNCE_TIMEOUT_MS` (NIC-1666). An event or a click puts the job on the
 * turn queue in Postgres and sends a message to the SQS turn queue to wake a worker.
 * When the job can't be queued at Slack's last try either, its asker is told, alone (NIC-2625).
 * It wakes the worker for a duplicate too: a retry whose first try queued the job but failed to
 * wake anyone then still wakes one. An extra wake-up only finds nothing to start. Slack doesn't
 * retry a click, so a stop whose wake-up failed waits for the next wake-up; the person sees the
 * click fail and can click again.
 *
 * On its first request, a container reads the chat secret and the database secret and opens a
 * pool. If that fails, or enqueuing or reading the spend does, it answers 500 so Slack retries an
 * event or tells the person the command failed; the error it logs never quotes a secret. The signing secret is read again once it is
 * `SIGNING_SECRET_MAX_AGE_MS` old; if that read fails, the container keeps the one it has and
 * tries again after the same time.
 *
 * `GET /slack/manifest` answers the Slack app's manifest with this endpoint's URLs (NIC-1691),
 * before reading any secret, so it works before the app exists.
 *
 * It also serves the admin page (`ADMIN_ROUTES`, NIC-1636) when the chat secret has the Slack
 * app's `clientId` and `clientSecret`; without them those paths answer 404. Those two are read
 * once per container, so a new client secret takes effect as containers are replaced.
 *
 * It serves the connect pages (`CONNECT_ROUTES`, NIC-1871) and `/coworker connect` when the config
 * has a custom source, the chat secret has the Slack OAuth client, the bot token and the bot user
 * id, and the stack gives it the grant key secret; otherwise the pages answer 404 and the command
 * says there's nothing to connect.
 *
 * A POST to a routine's webhook (`handleRoutineWebhook`, NIC-1973) makes the routine due, for the
 * scheduler to start. It is signed with the routine's own secret, not Slack's, and answers 404 when
 * the stack gives no grant key.
 *
 * Opening the app's Home tab publishes the opener's App Home (NIC-1887) with the chat secret's bot
 * token: how to ask, the privacy notice's facts, and each custom source with whether the opener is
 * signed in to it, read from their own grants, and their connect link. It is built and published
 * while Slack waits for the acknowledgement, each Slack request limited to
 * `CONNECT_SLACK_TIMEOUT_MS`; a failure is logged and the event still acknowledged.
 */
export function createChatHandler(deps: ChatEndpointDeps) {
  let runtime: Promise<ChatRuntime> | undefined;
  return async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
    // Before any secret is read: a new stack's chat secret is a placeholder until the app exists.
    if (event.rawPath === MANIFEST_ROUTE && event.requestContext.http.method === "GET") {
      return manifestResponse(event);
    }
    const isAdmin = ADMIN_PATHS.has(event.rawPath);
    const isConnect = CONNECT_PATHS.has(event.rawPath);
    const handle =
      event.requestContext.http.method === "POST" ? HANDLERS[event.rawPath] : undefined;
    const webhook =
      event.requestContext.http.method === "POST" ? routineOfWebhookPath(event.rawPath) : undefined;
    if (handle === undefined && !isAdmin && !isConnect && webhook === undefined) {
      return { statusCode: 404, body: "" };
    }
    runtime ??= loadRuntime(deps);
    let loaded: ChatRuntime;
    try {
      loaded = await runtime;
    } catch (error) {
      runtime = undefined;
      console.error("coworker: the chat endpoint couldn't load its settings", errorText(error));
      if (isConnect) return pageResult(brokenConnectPage(500, CONNECT_FAILED_TEXT));
      if (isAdmin) return adminFailed(event);
      return { statusCode: 500, body: "" };
    }
    if (webhook !== undefined) return webhookResponse(webhook, event, loaded, deps);
    // Past the check above, a path with no Slack handler is an admin or connect page.
    if (handle === undefined) {
      return isConnect ? connectResponse(event, loaded, deps) : adminResponse(event, loaded, deps);
    }
    const signingSecret = await freshSigningSecret(deps, loaded);
    const request: SignedRequest = {
      timestamp: event.headers["x-slack-request-timestamp"],
      signature: event.headers["x-slack-signature"],
      retry: event.headers["x-slack-retry-num"],
      rawBody: rawBody(event),
    };
    try {
      const response = await handle(request, {
        signingSecret,
        now: () => deps.now(),
        enqueue: loaded.enqueue,
        deactivated: loaded.deactivated,
        spendReport: loaded.spendReport,
        requestSpendExport: loaded.requestSpendExport,
        requestPersonJob: loaded.requestPersonJob,
        pauseSwitch: loaded.pauseSwitch,
        channelPauses: loaded.channelPauses,
        followUps: loaded.followUps,
        writes: loaded.writes,
        routines: loaded.routines,
        people: loaded.people,
        routineWebhooks: loaded.webhooks?.at(`https://${event.requestContext.domainName}`),
        capUsd: loaded.capUsd,
        admins: loaded.admins,
        connections: loaded.connections?.(`https://${event.requestContext.domainName}`),
        forgetSignIn: loaded.forgetSignIn,
        homeOpened: loaded.home?.(`https://${event.requestContext.domainName}`),
        decideClick: loaded.decideClick,
        undoClick: loaded.undoClick,
      });
      return {
        statusCode: response.status,
        headers: { "content-type": response.contentType ?? "text/plain" },
        body: response.body,
      };
    } catch (error) {
      console.error("coworker: couldn't handle a chat request", errorText(error));
      return { statusCode: 500, body: "" };
    }
  };
}

/** What the admin and connect pages say when they aren't set up, or fail to load (NIC-2557). */
export const ADMIN_NOT_SET_UP_TEXT =
  "The admin page isn't set up. It needs the Slack app's client id and client secret in the coworker's chat secret. If they are there already, the coworker hasn't read them yet: step 4 of docs/coworker-revoke.md says how to make it.";
export const ADMIN_FAILED_TEXT =
  "The admin page couldn't be loaded. If the coworker is new, finish setting up its Slack app first (docs/coworker-slack-app.md). Otherwise try again in a minute, and if it keeps failing, check the coworker's logs.";
/** For a button on the admin page: whether it took effect isn't known here. */
export const ADMIN_BUTTON_FAILED_TEXT =
  "Something failed, so what you asked for may not have happened. Wait a minute, open the admin page again to check, and press the button again if it's needed. If it keeps failing, check the coworker's logs.";
export const CONNECT_NOT_SET_UP_TEXT =
  "The coworker has nothing to connect right now. If you followed a link from Slack, ask an admin to check the coworker's setup.";
export const CONNECT_FAILED_TEXT =
  "The coworker couldn't finish this step. Wait a minute, then run /coworker connect in Slack again for a new link. If it keeps failing, ask an admin to check the coworker's logs.";

const ADMIN_PATHS: ReadonlySet<string> = new Set(Object.values(ADMIN_ROUTES));
const CONNECT_PATHS: ReadonlySet<string> = new Set(Object.values(CONNECT_ROUTES));

/**
 * The Slack app manifest (NIC-1691) with this endpoint's own URLs, from the host the request came
 * to. It holds no secret: only scopes, events and URLs.
 */
function manifestResponse(event: APIGatewayProxyEventV2): APIGatewayProxyStructuredResultV2 {
  const manifest = slackAppManifest(`https://${event.requestContext.domainName}`);
  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: `${JSON.stringify(manifest, null, 2)}\n`,
  };
}

async function adminResponse(
  event: APIGatewayProxyEventV2,
  runtime: ChatRuntime,
  deps: ChatEndpointDeps,
): Promise<APIGatewayProxyStructuredResultV2> {
  if (runtime.admin === undefined) return pageResult(brokenPage(404, ADMIN_NOT_SET_UP_TEXT));
  try {
    const response = await handleAdmin(pageRequest(event), {
      ...runtime.admin,
      now: () => deps.now(),
    });
    return pageResult(response);
  } catch (error) {
    console.error("coworker: couldn't handle an admin page request", errorText(error));
    return adminFailed(event);
  }
}

function adminFailed(event: APIGatewayProxyEventV2): APIGatewayProxyStructuredResultV2 {
  const pressed = event.requestContext.http.method === "POST";
  return pageResult(brokenPage(500, pressed ? ADMIN_BUTTON_FAILED_TEXT : ADMIN_FAILED_TEXT));
}

async function webhookResponse(
  id: number,
  event: APIGatewayProxyEventV2,
  runtime: ChatRuntime,
  deps: ChatEndpointDeps,
): Promise<APIGatewayProxyStructuredResultV2> {
  if (runtime.webhooks === undefined) return { statusCode: 404, body: "" };
  const request: SignedRequest = {
    timestamp: event.headers["x-coworker-timestamp"],
    signature: event.headers["x-coworker-signature"],
    rawBody: rawBody(event),
  };
  try {
    const response = await handleRoutineWebhook(id, request, {
      ...runtime.webhooks.request,
      now: () => deps.now(),
    });
    return {
      statusCode: response.status,
      headers: { "content-type": "text/plain" },
      body: response.body,
    };
  } catch (error) {
    console.error("coworker: couldn't handle a routine's webhook", errorText(error));
    return { statusCode: 500, body: "" };
  }
}

async function connectResponse(
  event: APIGatewayProxyEventV2,
  runtime: ChatRuntime,
  deps: ChatEndpointDeps,
): Promise<APIGatewayProxyStructuredResultV2> {
  if (runtime.connect === undefined)
    return pageResult(brokenConnectPage(404, CONNECT_NOT_SET_UP_TEXT));
  try {
    const response = await handleConnect(pageRequest(event), {
      ...runtime.connect,
      now: () => deps.now(),
    });
    return pageResult(response);
  } catch (error) {
    console.error("coworker: couldn't handle a connect page request", errorText(error));
    return pageResult(brokenConnectPage(500, CONNECT_FAILED_TEXT));
  }
}

/** A browser's request to the admin or connect pages. */
function pageRequest(event: APIGatewayProxyEventV2) {
  return {
    method: event.requestContext.http.method,
    path: event.rawPath,
    query: new URLSearchParams(event.rawQueryString),
    cookies: parseCookies([
      ...(event.cookies ?? []),
      ...(event.headers.cookie ? [event.headers.cookie] : []),
    ]),
    origin: `https://${event.requestContext.domainName}`,
    sentOrigin: event.headers.origin,
  };
}

function pageResult(response: {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly cookies: readonly string[];
  readonly body: string;
}): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: response.status,
    headers: { ...response.headers },
    cookies: [...response.cookies],
    body: response.body,
  };
}

/** The body as Slack sent it. The HTTP API base64-encodes a body it doesn't take for text. */
function rawBody(event: APIGatewayProxyEventV2): string {
  const body = event.body ?? "";
  return event.isBase64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;
}

async function loadRuntime(deps: ChatEndpointDeps): Promise<ChatRuntime> {
  const env = deps.env;
  const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
  const database = env.COWORKER_DATABASE_NAME;
  const chatArn = env.COWORKER_CHAT_SECRET_ARN;
  const queueUrl = env.COWORKER_TURN_QUEUE_URL;
  const configJson = env.COWORKER_CONFIG;
  const exportQueueUrl = env.COWORKER_EXPORT_QUEUE_URL;
  if (!databaseArn || !database || !chatArn || !queueUrl || !configJson || !exportQueueUrl) {
    throw new Error(
      "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME, COWORKER_CHAT_SECRET_ARN, COWORKER_TURN_QUEUE_URL, COWORKER_CONFIG and COWORKER_EXPORT_QUEUE_URL must be set",
    );
  }
  const config = coworkerSchema.parse(JSON.parse(configJson));
  const [databaseValue, chatValue] = await Promise.all([
    readRequiredSecret(deps, databaseArn, "database secret"),
    readRequiredSecret(deps, chatArn, "chat secret"),
  ]);
  const signingSecret: SigningSecret = {
    value: readSigningSecret(chatValue),
    readAt: deps.now().getTime(),
    refreshing: undefined,
  };
  const client = readAdminClient(chatValue);
  const pool = openDatabase(deps, databaseValue, database);
  const queue = createTurnQueue(pool, TURN_QUEUE_OPTIONS);
  const budget = createSpendBudget(pool, { capUsd: config.monthlyCapUsd });
  const botToken = readBotToken(chatValue);
  const pauseSwitch = announcingSwitch(
    createPauseSwitch(pool),
    createSwitchAnnouncer({
      channel: config.alertChannel,
      call:
        botToken === undefined
          ? undefined
          : createSlackCall({
              token: botToken,
              timeoutMs: SWITCH_ANNOUNCE_TIMEOUT_MS,
              ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
            }),
    }),
  );
  const grantArn = env.COWORKER_GRANT_KEY_SECRET_ARN;
  const customSources = new Map(
    config.sources.flatMap((source) =>
      "auth" in source ? [[source.name, new URL(source.url)] as const] : [],
    ),
  );
  // A source none of whose tools are allowed can't be read, so no one is asked to connect it
  // (NIC-2458), and the model isn't told about it either (`composeWorker`).
  const withoutTools = new Set(
    [...customSources.keys()].filter(
      (name) => !config.allowedTools.some((tool) => tool.startsWith(`${name}__`)),
    ),
  );
  const botUserId = readBotUserId(chatValue);
  if (botUserId !== undefined) logWrongBotUserId(botUserId);
  const canConnect =
    client !== undefined &&
    botToken !== undefined &&
    botUserId !== undefined &&
    grantArn !== undefined &&
    grantArn !== "";
  if (customSources.size > 0 && !canConnect) {
    // Not the values: only which settings are missing, for whoever set the coworker up.
    console.warn(
      "coworker: custom sources are set up, but no one can connect them: the chat secret needs slack.clientId, slack.clientSecret, slack.botToken and slack.botUserId, and the stack COWORKER_GRANT_KEY_SECRET_ARN",
    );
  }
  const connecting =
    canConnect && customSources.size > 0
      ? await connectSettings(deps, {
          client,
          botToken,
          botUserId,
          grantArn,
          customSources,
          withoutTools,
          pool,
        })
      : undefined;
  const homeCall =
    botToken === undefined
      ? undefined
      : createSlackCall({
          token: botToken,
          timeoutMs: CONNECT_SLACK_TIMEOUT_MS,
          ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        });
  // The admin page isn't held to Slack's three seconds, so its calls may take longer.
  const adminCall =
    botToken === undefined
      ? undefined
      : createSlackCall({
          token: botToken,
          timeoutMs: NAME_TIMEOUT_MS,
          ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        });
  const adminUsers =
    adminCall === undefined ? undefined : createSlackUsers(adminCall, { maxAgeMs: 60_000 });
  const homeUsers =
    homeCall === undefined ? undefined : createSlackUsers(homeCall, { maxAgeMs: 60_000 });
  const personStore = createPersonStore(pool);
  // What the Home tab says about this person's sources, or why the coworker doesn't answer them,
  // which it says also when there is no source to connect (NIC-2459). With nothing to connect, a
  // lookup that fails doesn't keep the rest of the page from being published.
  const homeSources = async (origin: string, userId: string): Promise<HomeSources> => {
    let found: Connector | undefined;
    if (homeUsers !== undefined && botUserId !== undefined) {
      try {
        found = await connectingPerson(
          homeUsers,
          (email) => personStore.personByEmail(email),
          botUserId,
          userId,
        );
      } catch (error) {
        if (connecting !== undefined) throw error;
        console.warn("coworker: couldn't look up who opened the App Home", {
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    if (found?.ok === false) return { kind: "refused", reply: found.reply };
    if (customSources.size === 0) return { kind: "unset" };
    if (connecting === undefined || found === undefined) return { kind: "none" };
    return connecting.homeSources(origin, userId, found.personId);
  };
  const privacyText = privacyNoticeText(config.auditRetentionDays);
  const decisions = createActionDecisions(pool);
  const undos = createActionUndos(pool);
  const respond = createSlackResponder({
    timeoutMs: CONNECT_SLACK_TIMEOUT_MS,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  const requestSpendExport: SlackCommandDeps["requestSpendExport"] = async (userId, month) => {
    const at = new Date(deps.now());
    // Day 0 is the last day of the month before.
    if (month === "last") at.setUTCDate(0);
    // The month asked for, by this clock, so a retry after the month ends still sends it (NIC-1931).
    const request: SpendExportRequest = { userId, period: at.toISOString().slice(0, 7) };
    await deps.sendExport(exportQueueUrl, JSON.stringify(request));
  };
  // `/coworker export` and `/coworker forget` go on the same queue as the spend CSV (NIC-1698).
  // The writes-off switch (NIC-1900), for `/coworker writes` and the admin page's Writes tab.
  const writesSwitch = createWritesSwitch(pool);
  const sourceNames = config.sources.map((source) => source.name);
  const requestPersonJob: SlackCommandDeps["requestPersonJob"] = async (kind, userId, subject) => {
    const request: PersonRequest = { kind: `person-${kind}`, userId, subject };
    await deps.sendExport(exportQueueUrl, JSON.stringify(request));
  };
  const routines = createRoutineStore(pool);
  // Read when a webhook first needs it, so it adds nothing to the time Slack's first request takes.
  let grantKey: Promise<Buffer> | undefined;
  const webhookKey = (arn: string) => () => {
    grantKey ??= readRequiredSecret(deps, arn, "grant key secret").then(grantKeyFrom);
    grantKey.catch(() => {
      grantKey = undefined;
    });
    return grantKey;
  };
  return {
    chatArn,
    signingSecret,
    spendReport: () => budget.report(),
    requestSpendExport,
    requestPersonJob,
    pauseSwitch,
    channelPauses: createChannelPauses(pool),
    followUps: createFollowUpStore(pool),
    // `/coworker writes off` (NIC-1900), everywhere or for one configured source.
    writes: { switch: writesSwitch, sources: sourceNames },
    // `/coworker routine` (NIC-1943).
    routines: {
      ...routines,
      spentByRoutine: () => readRoutinesSpend(pool),
      routineCapUsd: routineCapUsd(config),
      runCapUsd: config.caps.maxCostUsd,
    },
    // `/coworker people` (NIC-2056).
    people:
      homeCall === undefined || botUserId === undefined
        ? undefined
        : (words, adminId) =>
            peopleCommand(
              {
                // Long enough to read each user once for a command, and no longer.
                users: createSlackUsers(homeCall, { maxAgeMs: 60_000 }),
                store: createPersonStore(pool),
                botUserId,
                admins: new Set(config.admins),
              },
              words,
              adminId,
            ),
    webhooks:
      grantArn === undefined || grantArn === ""
        ? undefined
        : {
            request: {
              store: routines,
              grantKey: webhookKey(grantArn),
              paused: async () => (await pauseSwitch.state()) !== undefined,
            },
            at: (origin) => createRoutineWebhooks(routines, webhookKey(grantArn), origin),
          },
    capUsd: config.monthlyCapUsd,
    admins: new Set(config.admins),
    admin:
      client === undefined
        ? undefined
        : {
            client,
            key: cookieKey(client.clientSecret),
            admins: new Set(config.admins),
            deactivated:
              adminUsers === undefined
                ? undefined
                : async (userId) => (await adminUsers.get(userId))?.deleted === true,
            exchange: (code, redirectUri, nonce) =>
              exchangeCode(client, code, redirectUri, nonce, deps.now(), deps.fetch),
            capUsd: config.monthlyCapUsd,
            spendReport: (top) => budget.report(top),
            dailySpend: () => budget.daily(),
            requestSpendExport,
            pauseSwitch,
            live: async (now) =>
              assembleLive(await readLiveRows(pool, startOfDay(now)), now, {
                caps: config.caps,
                maxAttempts: TURN_QUEUE_OPTIONS.maxAttempts,
              }),
            // The Writes tab (NIC-1901).
            writes: {
              sources: sourceNames,
              read: (since, now, filter) => readWriteRows(pool, since, now, filter),
              off: () => writesSwitch.state(),
            },
            // People's and public channels' names (NIC-2221).
            names: adminCall === undefined ? undefined : createSlackNames(adminCall),
          },
    connect: connecting?.connect,
    connections: connecting?.connections,
    forgetSignIn: (userId, source) => deleteSlackUserGrant(pool, userId, source),
    home:
      homeCall === undefined
        ? undefined
        : (origin) =>
            async ({ userId }) => {
              const view = homeView({
                privacyText,
                sources: await homeSources(origin, userId),
                noSourcesText: NO_SOURCES_TEXT,
                linkMinutes: LINK_MINUTES,
              });
              await publishHome(homeCall, userId, view);
            },
    // An approval wakes a worker, which runs the action (NIC-1899). If the wake-up can't be sent,
    // the action runs when a worker next wakes for anything else; the decision stands either way.
    decideClick: async (click, responseUrl) => {
      const result = await handleApprovalClick(click, {
        decisions,
        now: () => deps.now(),
        respond: (answer) => respond(responseUrl, answer),
      });
      if (result.kind === "decided" && result.action.state === "approved") {
        try {
          await deps.sendWake(queueUrl);
        } catch (error) {
          console.error(
            "coworker: couldn't wake a worker for an approved write",
            error instanceof Error ? error.name : typeof error,
          );
        }
      }
    },
    // An undo is stored approved, so it wakes a worker as an approval does (NIC-1912). The rules
    // are the ones deployed now: an undo taken out of the write rule since the write ran is refused.
    undoClick: async (click, responseUrl) => {
      const result = await handleUndoClick(click, {
        undos,
        undoTool: undoToolOf(config.writes.allow),
        undoMinutes: config.writes.undoMinutes,
        now: () => deps.now(),
        respond: (answer) => respond(responseUrl, answer),
      });
      if (result.kind === "held") {
        try {
          await deps.sendWake(queueUrl);
        } catch (error) {
          console.error(
            "coworker: couldn't wake a worker for an undo",
            error instanceof Error ? error.name : typeof error,
          );
        }
      }
    },
    enqueue: async (job: TurnJob, eventId: string, lastTry: boolean) => {
      try {
        await queue.enqueue(job, eventId);
      } catch (error) {
        // Not a job whose wake-up alone fails: the next minute's pass sends another.
        if (lastTry && adminCall !== undefined) {
          await tellAlone(adminCall, job, NOT_TAKEN_TEXT).catch((failed: unknown) => {
            console.warn(
              "coworker: couldn't tell an asker that their question wasn't taken",
              failed instanceof Error ? failed.message : typeof failed,
            );
          });
        }
        throw error;
      }
      await deps.sendWake(queueUrl);
    },
    // Whether or not custom sources are set up now: a source removed from the config can still
    // have sign-ins stored. With connecting set up, each sign-in that opens is also revoked at its
    // source (NIC-1919); without it, nothing is opened, so no grant key is needed.
    deactivated: async (userId: string) => {
      const { deleted, revoked } =
        connecting === undefined
          ? { deleted: await deleteSlackUserGrants(pool, userId), revoked: 0 }
          : await connecting.deactivated(userId);
      if (deleted > 0) {
        console.log("coworker: deleted a deactivated Slack account's sign-ins to custom sources", {
          deleted,
          revoked,
        });
      }
      // The account's routines would run as someone who has left (NIC-1969).
      const paused = await routines.pauseCreatedBy("slack", userId, CREATOR_DEACTIVATED_REASON);
      if (paused > 0) {
        console.log("coworker: paused a deactivated Slack account's routines", { paused });
      }
      // Its held writes expire, so none waits for it to come back (NIC-1970).
      const expired = await expireSlackUserActions(pool, userId, deps.now());
      if (expired > 0) {
        console.log("coworker: expired a deactivated Slack account's held writes", { expired });
      }
    },
  };
}

/**
 * The connect pages' settings and the `/coworker connect` commands (NIC-1871). A person is checked
 * as a question's asker would be (`connectingPerson`), with Slack's `users.info` and the person
 * list, and the link names them, their Slack account and the source.
 */
async function connectSettings(
  deps: ChatEndpointDeps,
  settings: {
    readonly client: SlackClient;
    readonly botToken: string;
    readonly botUserId: string;
    readonly grantArn: string;
    readonly customSources: ReadonlyMap<string, URL>;
    readonly withoutTools: ReadonlySet<string>;
    readonly pool: ReturnType<typeof openDatabase>;
  },
): Promise<{
  connect: Omit<ConnectDeps, "now">;
  connections: (origin: string) => SourceConnections;
  homeSources: (origin: string, userId: string, personId: string) => Promise<HomeSources>;
  deactivated: (userId: string) => Promise<{ deleted: number; revoked: number }>;
}> {
  const { client, pool } = settings;
  const grantKey = grantKeyFrom(
    await readRequiredSecret(deps, settings.grantArn, "grant key secret"),
  );
  const key = connectKey(client.clientSecret);
  const grants = createGrantStore(pool, grantKey, settings.customSources);
  const clients = createSourceClientStore(pool, grantKey);
  const people = createPersonStore(pool);
  const users = createSlackUsers(
    createSlackCall({
      token: settings.botToken,
      timeoutMs: CONNECT_SLACK_TIMEOUT_MS,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    }),
    { maxAgeMs: 60_000 },
  );
  const person = (userId: string) =>
    connectingPerson(users, (email) => people.personByEmail(email), settings.botUserId, userId);
  // Asks the source to revoke a deleted grant. Best effort: the grant is already gone, so a source
  // that can't be reached only means the person is told to remove the access themselves.
  const revoked = async (
    source: string,
    grant: Grant | undefined,
    madeWith?: SourceClient,
  ): Promise<boolean> => {
    const server = settings.customSources.get(source);
    if (grant === undefined || server === undefined) return false;
    try {
      const sourceClient = madeWith ?? (await clients.get(source, server.href));
      return sourceClient !== undefined && (await revokeGrant(sourceClient, grant, deps.fetch));
    } catch (error) {
      // The error's kind only: its message could quote the source's answer.
      console.warn("coworker: couldn't revoke a sign-in at its source", {
        source,
        error: error instanceof Error ? error.name : typeof error,
      });
      return false;
    }
  };
  // A deactivated Slack account (NIC-1919): every sign-in it connected is deleted first, then
  // each that opens is revoked at its source, all at once, so the event is still acknowledged
  // within Slack's three seconds (`REVOKE_TIMEOUT_MS`). A revoke that fails or times out is only
  // logged: the sign-in is already gone, and Slack's retry finds nothing left to revoke.
  const deactivated = async (userId: string) => {
    const taken = await grants.takeSlackUser(userId);
    const results = await Promise.all(taken.map(({ source, grant }) => revoked(source, grant)));
    return { deleted: taken.length, revoked: results.filter(Boolean).length };
  };
  return {
    connect: {
      client,
      key,
      grantKey,
      exchange: (code, redirectUri, nonce) =>
        exchangeCode(client, code, redirectUri, nonce, deps.now(), deps.fetch),
      sources: settings.customSources,
      clients,
      grants,
      register: (serverUrl, redirectUri) => registerSource(serverUrl, redirectUri, deps.fetch),
      corrected: (source, serverUrl) => withPublishedResource(source, serverUrl, deps.fetch),
      finish: (source, code, verifier, redirectUri, now) =>
        finishSignIn(source, code, verifier, redirectUri, now, deps.fetch),
      revoke: revoked,
      // Reads Slack anew: `users` may hold the answer from before the deactivation.
      // A page isn't held to Slack's three seconds, so this may take longer than a command's.
      async endIfDeactivated(userId) {
        const patient = createSlackCall({
          token: settings.botToken,
          timeoutMs: NAME_TIMEOUT_MS,
          ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        });
        try {
          const user = await createSlackUsers(patient, { maxAgeMs: 0 }).get(userId);
          if (user?.deleted !== true) return false;
        } catch (error) {
          console.warn(
            "coworker: couldn't ask Slack whether an account that connected a source is active",
            errorText(error),
          );
          return false;
        }
        const ended = await deactivated(userId);
        console.log("coworker: ended a sign-in finished by a deactivated Slack account", ended);
        return true;
      },
    },
    connections: (origin) => ({
      sources: [...settings.customSources.keys()],
      withoutTools: settings.withoutTools,
      async link(userId, source) {
        const found = await person(userId);
        if (!found.ok) return found;
        const target = { personId: found.personId, slackUserId: userId, source };
        return { ok: true, url: connectLink(origin, key, target, deps.now()) };
      },
      // Also the sign-in this Slack account connected as an earlier person entry, or before it was
      // refused: a changed email or a guest account must not strand it (NIC-2166).
      async disconnect(userId, source) {
        const found = await person(userId);
        const taken = await grants.take(source, userId, found.ok ? found.personId : undefined);
        if (taken.length === 0) {
          return found.ok ? { ok: true, removed: false, revoked: false } : found;
        }
        const results = await Promise.all(taken.map((grant) => revoked(source, grant)));
        return { ok: true, removed: true, revoked: results.every(Boolean) };
      },
    }),
    // The App Home's sources (NIC-1887): this Slack user's own grants only, read by the person
    // `connectingPerson` resolves for them, as `/coworker connect` would. A grant that doesn't open
    // (`GrantStore.get`), or whose token expired with no refresh token (`hasLapsed`), shows as not
    // connected, as the tool gateway treats it. One the source refuses still shows as signed
    // in, also after a question found that out: the tab asks no source, and no refusal is stored.
    async homeSources(origin, userId, personId) {
      const sources = [];
      for (const name of settings.customSources.keys()) {
        if (settings.withoutTools.has(name)) continue;
        const grant = await grants.get(personId, name, userId);
        const target = { personId, slackUserId: userId, source: name };
        sources.push({
          name,
          connected: grant !== undefined && !hasLapsed(grant, deps.now()),
          connectUrl: connectLink(origin, key, target, deps.now()),
        });
      }
      return { kind: "listed", sources, withoutTools: [...settings.withoutTools] };
    },
    deactivated,
  };
}

/**
 * The signing secret, read again when it is `SIGNING_SECRET_MAX_AGE_MS` old. Requests that arrive
 * during a read wait for the same one, for at most `SIGNING_SECRET_READ_WAIT_MS`; past that they
 * use the secret the container holds, and the read goes on for later requests. Never throws.
 */
async function freshSigningSecret(deps: ChatEndpointDeps, runtime: ChatRuntime): Promise<string> {
  const secret = runtime.signingSecret;
  if (deps.now().getTime() - secret.readAt >= SIGNING_SECRET_MAX_AGE_MS) {
    secret.refreshing ??= readAgain(deps, runtime.chatArn, secret).finally(() => {
      secret.refreshing = undefined;
    });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      secret.refreshing,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SIGNING_SECRET_READ_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  return secret.value;
}

async function readAgain(deps: ChatEndpointDeps, arn: string, secret: SigningSecret) {
  try {
    secret.value = readSigningSecret(await readRequiredSecret(deps, arn, "chat secret"));
  } catch (error) {
    console.error(
      "coworker: couldn't read the chat secret again; kept the one it had",
      errorText(error),
    );
  }
  secret.readAt = deps.now().getTime();
}

/** The bot token from the chat secret, or undefined when it has none. */
function readBotToken(chatValue: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    return undefined;
  }
  const parsed = BotTokenSchema.safeParse(json);
  return parsed.success ? parsed.data.slack.botToken : undefined;
}

/** The bot's own user id from the chat secret, or undefined when it has none. */
function readBotUserId(chatValue: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    return undefined;
  }
  const parsed = BotUserSchema.safeParse(json);
  return parsed.success ? parsed.data.slack.botUserId : undefined;
}

/** The Slack app's OAuth client from the chat secret, or undefined when it has none. */
function readAdminClient(chatValue: string): SlackClient | undefined {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    return undefined;
  }
  const parsed = AdminSecretSchema.safeParse(json);
  return parsed.success ? parsed.data.slack : undefined;
}

function readSigningSecret(chatValue: string): string {
  let json: unknown;
  try {
    json = JSON.parse(chatValue);
  } catch {
    throw new Error("the coworker's chat secret is not JSON");
  }
  const parsed = EndpointSecretSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error("the coworker's chat secret has no slack.signingSecret");
  }
  return parsed.data.slack.signingSecret;
}

/** The Lambda entry point. */
const sendToQueue = queueSender(new SQSClient({}), CHAT_QUEUE_SEND_TIMEOUT_MS);
export const handler = createChatHandler({
  ...awsDeps(),
  sendWake: (queueUrl) => sendToQueue(queueUrl, "wake"),
  sendExport: sendToQueue,
  now: () => new Date(),
});
