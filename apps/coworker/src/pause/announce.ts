import type { SlackCall } from "../chat/slack/index.js";
import type { PauseSwitch } from "./store.js";

/** A change to the kill switch. */
export type SwitchChange = "paused" | "resumed";

export interface AnnounceOptions {
  /** `coworker.alertChannel`. Unset, a change is only logged. */
  readonly channel?: string | undefined;
  /** Posts to Slack with the bot token. Unset, a change is only logged. */
  readonly call?: SlackCall | undefined;
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/** What the alert channel is told. */
export function switchChangeText(change: SwitchChange, userId: string): string {
  return change === "paused"
    ? `<@${userId}> paused the coworker. It starts no new turn anywhere until an admin resumes it. A write approved meanwhile fails and has to be asked for again, and a routine's run due then is skipped.`
    : `<@${userId}> resumed the coworker. It is answering again.`;
}

/**
 * Tells the coworker's admins about a change to the kill switch (NIC-1666). It always logs the
 * change and who made it, and posts it to the alert channel when one is set. A failed post is
 * logged, not thrown: the switch has already changed.
 */
export function createSwitchAnnouncer({
  channel,
  call,
  log = (message, detail) => console.warn(message, detail),
}: AnnounceOptions): (change: SwitchChange, userId: string) => Promise<void> {
  return async (change, userId) => {
    log("coworker: kill switch changed", { change, by: userId });
    if (channel === undefined || call === undefined) return;
    try {
      await call("chat.postMessage", { channel, text: switchChangeText(change, userId) });
    } catch (error) {
      log("coworker: couldn't post the kill switch change", {
        change,
        error: error instanceof Error ? error.message : "unknown error",
      });
    }
  };
}

/**
 * The switch, telling `announce` about each pause and resume that changed it. A pause of a paused
 * coworker, or a resume of one that wasn't, changes nothing and says nothing.
 */
export function announcingSwitch(
  inner: PauseSwitch,
  announce: (change: SwitchChange, userId: string) => Promise<void>,
): PauseSwitch {
  return {
    state: () => inner.state(),
    async pause(userId) {
      const changed = await inner.pause(userId);
      if (changed) await announce("paused", userId);
      return changed;
    },
    async resume(userId) {
      const changed = await inner.resume(userId);
      if (changed) await announce("resumed", userId);
      return changed;
    },
  };
}
