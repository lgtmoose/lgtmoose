import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { authJsonSecrets } from "./auth.js";

/** How often a run looks for a refreshed `auth.json`, and the first wait between hand-backs. */
export const AUTH_CHECK_MS = 1000;
/** The largest `auth.json` read; real ones are a few KB. */
export const MAX_AUTH_BYTES = 64 * 1024;

/**
 * The text of `auth.json`, or undefined when it isn't a plain file of a sensible size. Commands
 * the model runs may be able to reach the file, so a link isn't followed, and a pipe never
 * blocks the read.
 */
async function readAuthFile(path: string): Promise<string | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return undefined;
      const { bytesRead, buffer } = await file.read(Buffer.alloc(MAX_AUTH_BYTES + 1));
      return bytesRead > MAX_AUTH_BYTES ? undefined : buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Hands a ChatGPT sign-in's `auth.json` back once Codex has refreshed it, during the run and at
 * its end. A refresh retires the old refresh token, and a stopped sandbox gets no time to hand
 * the new one back (NIC-2520). Its contents are never logged.
 */
export class RefreshedAuth {
  private handed: string;
  private timer: NodeJS.Timeout | undefined;
  /** The hand-back in flight during the run, if any. Never rejects. */
  private inFlight: Promise<void> | undefined;
  private nextAt = 0;
  private waitMs = AUTH_CHECK_MS;

  constructor(
    private readonly path: string,
    /** The `auth.json` the run started with. */
    private readonly original: string,
    /** The run's secrets: refreshed tokens are added, so they're redacted and checked for too. */
    private readonly secrets: string[],
    private readonly handBack: (authJson: string) => Promise<void> | void,
  ) {
    this.handed = original;
  }

  /** Looks for a refresh every `AUTH_CHECK_MS` until `finish`. */
  start(): void {
    this.timer = setInterval(() => {
      this.inFlight ??= this.check().finally(() => (this.inFlight = undefined));
    }, AUTH_CHECK_MS);
    this.timer.unref();
  }

  /** Reads the file, and adds the tokens in it to the run's secrets. */
  async read(): Promise<string | undefined> {
    const text = await readAuthFile(this.path);
    if (text === undefined || text === this.original) return text;
    for (const secret of authJsonSecrets(text)) {
      if (!this.secrets.includes(secret)) this.secrets.push(secret);
    }
    return text;
  }

  /**
   * Stops looking, waits for a hand-back in flight, so an older refresh never lands after a
   * newer one, then hands back what's new since. Throws when that fails.
   */
  async finish(): Promise<void> {
    clearInterval(this.timer);
    await this.inFlight;
    const text = await this.read();
    if (this.isNew(text)) await this.handBack(text);
  }

  /** One look during the run. The wait doubles after each hand-back, whether or not it worked. */
  private async check(): Promise<void> {
    const text = await this.read();
    if (!this.isNew(text) || Date.now() < this.nextAt) return;
    try {
      await this.handBack(text);
      this.handed = text;
    } catch {
      // Tried again later, and at the end of the run, which reports it.
    }
    this.nextAt = Date.now() + this.waitMs;
    this.waitMs *= 2;
  }

  /** Never the sign-in the run started with, nor a file Codex is still writing. */
  private isNew(text: string | undefined): text is string {
    return text !== undefined && text !== this.original && text !== this.handed && isJson(text);
  }
}
