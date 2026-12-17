import type pg from "pg";

/**
 * Under Docker Compose the chat and worker services share only the database, so a wake-up for the
 * worker is a Postgres notification on this channel (NIC-1922), where the Lambdas send a message
 * to the turn queue. It carries no payload: the jobs are in Postgres, as on AWS.
 */
export const WAKE_CHANNEL = "coworker_wake";

/** Wakes the worker. A lost notification only delays the work until the worker's next poll. */
export async function notifyWake(pool: Pick<pg.Pool, "query">): Promise<void> {
  await pool.query("select pg_notify($1, '')", [WAKE_CHANNEL]);
}

/** How long the worker waits to listen again after its listening connection drops. */
export const RELISTEN_MS = 5_000;

/** The part of a `pg.Client` the listener uses. */
export interface ListenClient {
  query(text: string): Promise<unknown>;
  on(event: "notification", listener: (message: { channel: string }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  end(): Promise<void>;
}

/**
 * Listens for wake-ups on a connection of its own (NIC-1927), calling `onWake` for each. When the
 * connection drops, or can't be opened, it calls `onWake` once, since a notification may have been
 * lost, and listens again after `relistenMs`. `stop` ends the connection and listens no more.
 */
export function listenForWakes(
  connect: () => Promise<ListenClient>,
  onWake: () => void,
  relistenMs = RELISTEN_MS,
): { stop(): Promise<void> } {
  let stopped = false;
  let client: ListenClient | undefined;
  let retry: NodeJS.Timeout | undefined;

  const dropped = (error?: unknown) => {
    if (stopped) return;
    if (error !== undefined) {
      console.error(
        "coworker: the worker stopped listening for wake-ups",
        error instanceof Error ? error.message : "unknown error",
      );
    }
    client = undefined;
    onWake();
    retry ??= setTimeout(() => {
      retry = undefined;
      void listen();
    }, relistenMs);
  };

  const listen = async () => {
    let opening: ListenClient | undefined;
    try {
      const opened = await connect();
      opening = opened;
      if (stopped) {
        await opened.end();
        return;
      }
      opened.on("notification", (message) => {
        if (message.channel === WAKE_CHANNEL) onWake();
      });
      // Once listening, an error or the end of the connection means listening again.
      opened.on("error", (error) => {
        if (client !== opened) return;
        dropped(error);
        void opened.end().catch(() => undefined);
      });
      opened.on("end", () => {
        if (client === opened) dropped(new Error("the connection ended"));
      });
      await opened.query(`listen ${WAKE_CHANNEL}`);
      if (stopped) {
        await opened.end();
        return;
      }
      client = opened;
    } catch (error) {
      void opening?.end().catch(() => undefined);
      dropped(error);
    }
  };

  void listen();
  return {
    async stop() {
      stopped = true;
      clearTimeout(retry);
      const open = client;
      client = undefined;
      await open?.end().catch(() => undefined);
    },
  };
}
