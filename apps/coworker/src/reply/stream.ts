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
 * Text from a `<` that may start a link (`<` then a scheme, or the start of one) waits for its
 * `>`, so a link is shown only once it is whole and filtered. Text that arrives while a preview
 * waits on the interval or on the one in flight is shown once that ends. The preview is a draft:
 * the finished reply replaces it.
 *
 * Not covered: the audience is the one read when the turn started, so someone who joins the
 * thread during the turn may see a preview that was checked without them.
 */
export class ReplyStream {
  readonly #input: ReplyStreamInput;
  readonly #now: () => number;
  #text = "";
  /** The labels read when the latest text was written: every earlier piece's are among them. */
  #labels: readonly Label[] = [];
  #shown = "";
  #lastShown = Number.NEGATIVE_INFINITY;
  #pending: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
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
    this.#labels = [...labels];
    if (!threadMayRead(this.#input, this.#labels)) {
      this.#stop();
      return;
    }
    this.#flush();
  }

  /**
   * Stops the stream and waits for a preview in flight, at most `maxWaitMs`. The caller then posts
   * the finished reply anyway, so the chat adapter sends updates to one message in order (see
   * `ChatPoster.update`): a preview still in flight then lands before the reply. A preview whose
   * request the adapter gave up on can still land late; it holds only what the thread could read
   * when the turn started.
   */
  async finish(maxWaitMs: number): Promise<void> {
    this.#stop();
    const pending = this.#pending;
    if (pending === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(maxWaitMs, 0));
      }),
    ]);
    clearTimeout(timer);
  }

  #stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Shows the text so far now, or once the interval and the preview in flight allow. */
  #flush(): void {
    if (this.#stopped || this.#pending !== undefined || this.#timer !== undefined) return;
    const wait = this.#lastShown + this.#input.minIntervalMs - this.#now();
    if (wait > 0) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.#flush();
      }, wait);
      return;
    }

    const preview = filterLinks(
      whole(this.#text),
      this.#labels,
      this.#input,
      "thread-reply",
    ).trim();
    if (preview.length > MAX_REPLY_CHARS) {
      this.#stop();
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
        this.#flush();
      });
  }
}

/** A `<` then nothing, or a scheme or the start of one: a link still streaming. */
const OPEN_LINK = /<([a-z][a-z0-9+.-]*(:[^<>]*)?)?$/i;

/** The text up to a link that is still streaming. */
function whole(text: string): string {
  const open = OPEN_LINK.exec(text);
  return open === null ? text : text.slice(0, open.index);
}
