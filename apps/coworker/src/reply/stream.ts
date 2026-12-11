import type { Label } from "../contracts/index.js";
import type { SlackReply } from "../links/index.js";
import { MAX_REPLY_CHARS } from "../loop/index.js";
import { filterLinks, threadMayRead, wrap, type ReplyContext } from "./plan.js";

export interface ReplyStreamInput extends ReplyContext {
  /**
   * Shows a preview in the thread, in place of the working message. The stream waits for one
   * preview to settle before it sends the next, so previews never land out of order.
   */
  readonly show: (preview: SlackReply) => Promise<void>;
  /** The least time between two previews, in milliseconds, to stay under Slack's rate limit. */
  readonly minIntervalMs: number;
  readonly now?: () => number;
}

/**
 * Streams a turn's reply into its thread while the turn runs (NIC-1423).
 *
 * Each piece of text comes with the labels the turn had read when the model wrote it. The stream
 * shows the text so far only while `decide` runs every one of those labels for the thread, with
 * the same link filter as the finished reply. Once a label doesn't run, or the text passes one
 * message's length, the stream stops for good, and the finished reply's plan decides the rest:
 * the preview it showed held only what the thread may read.
 *
 * Text after an unclosed `<` waits for its `>`, so a link is shown only once it is whole and
 * filtered. The preview is a draft: the finished reply replaces it.
 *
 * Not covered: the audience is the one read when the turn started, so someone who joins the
 * thread during the turn may see a preview that was checked without them.
 */
export class ReplyStream {
  readonly #input: ReplyStreamInput;
  readonly #now: () => number;
  #text = "";
  #shown = "";
  #lastShown = Number.NEGATIVE_INFINITY;
  #pending: Promise<void> | undefined;
  #stopped = false;

  constructor(input: ReplyStreamInput) {
    this.#input = input;
    this.#now = input.now ?? Date.now;
  }

  /** Whether the stream has stopped showing previews. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** Adds a piece of reply text, written with only `labels` read. Pass it as `onText`. */
  push(delta: string, labels: readonly Label[]): void {
    if (this.#stopped) return;
    this.#text += delta;
    if (!threadMayRead(this.#input, labels)) {
      this.#stopped = true;
      return;
    }
    if (this.#pending !== undefined) return;
    if (this.#now() - this.#lastShown < this.#input.minIntervalMs) return;

    const preview = filterLinks(whole(this.#text), labels, this.#input, "thread-reply").trim();
    if (preview.length > MAX_REPLY_CHARS) {
      this.#stopped = true;
      return;
    }
    if (preview === "" || preview === this.#shown) return;

    this.#shown = preview;
    this.#lastShown = this.#now();
    this.#pending = this.#input
      .show(wrap(preview, this.#input, "thread-reply"))
      .catch(() => undefined)
      .finally(() => {
        this.#pending = undefined;
      });
  }

  /**
   * Stops the stream and waits for a preview in flight, so the finished reply can replace it
   * without a late preview landing on top.
   */
  async finish(): Promise<void> {
    this.#stopped = true;
    await this.#pending;
  }
}

/** The text up to an unclosed `<`, which may be the start of a link still streaming. */
function whole(text: string): string {
  const open = text.lastIndexOf("<");
  return open !== -1 && !text.includes(">", open) ? text.slice(0, open) : text;
}
