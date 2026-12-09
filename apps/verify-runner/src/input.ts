import { isAbsolute, normalize } from "node:path";
import { z } from "zod";

/** The runner input format's version. */
export const INPUT_VERSION = 1;

/** Hosts the app may be served on: the app runs beside the runner, never somewhere else. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Defaults and ceilings for `limits`. */
export const LIMITS = {
  totalTimeoutMs: { default: 10 * 60_000, min: 5_000, max: 60 * 60_000 },
  stepTimeoutMs: { default: 10_000, min: 100, max: 120_000 },
  maxScreenshots: { default: 10, min: 0, max: 50 },
  maxAppOutputBytes: { default: 64 * 1024, min: 1024, max: 1024 * 1024 },
  maxConsoleErrors: { default: 50, min: 0, max: 200 },
  maxFailedRequests: { default: 50, min: 0, max: 200 },
} as const;

function limit(name: keyof typeof LIMITS) {
  const { default: fallback, min, max } = LIMITS[name];
  return z.int().min(min).max(max).default(fallback);
}

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "must be a variable name");

/**
 * A command: a string runs with `/bin/sh -c`; an array is an argv run directly, which is also how
 * a prebuilt image's entrypoint is given.
 */
// NUL can't be passed to a process, and Node's error for it quotes the whole value. These
// messages never quote the value, so a refused input can't leak it.
const noNul = (value: string) => !value.includes("\0");

/** The most variables `env` may have, and the longest value. */
const MAX_ENV_VARIABLES = 200;
const MAX_ENV_VALUE = 32 * 1024;
const NO_NUL = "must not contain NUL characters";

const Command = z.union([
  z.string().min(1).max(4096).refine(noNul, NO_NUL),
  z
    .array(z.string().max(4096).refine(noNul, NO_NUL))
    .min(1)
    .max(64)
    .refine((argv) => argv[0] !== "", "must start with a program name"),
]);

export const RunnerInputSchema = z
  .strictObject({
    version: z.literal(INPUT_VERSION),
    /** The checkout: an absolute path to the unpacked archive of the pull request's head. */
    checkoutDir: z.string().refine(noNul, NO_NUL).refine(isAbsolute, "must be an absolute path"),
    app: z.strictObject({
      /** Where to run the commands, relative to the checkout. Defaults to the checkout itself. */
      cwd: z
        .string()
        .refine(noNul, NO_NUL)
        .refine(
          (value) => !isAbsolute(value) && !normalize(value).split(/[\\/]/).includes(".."),
          "must be a path inside the checkout",
        )
        .optional(),
      /** Commands that run to completion before the app starts (install, build). */
      setup: z.array(Command).max(10).optional(),
      /** The command that starts the app and keeps running. */
      start: Command,
      /** The app's origin, on loopback: `http://127.0.0.1:3000`. */
      // http only: an https app on loopback would have a certificate nothing trusts, and the
      // runner doesn't turn certificate checks off.
      baseUrl: z.url({ protocol: /^http$/ }).refine((value) => {
        const url = new URL(value);
        return (
          LOOPBACK_HOSTS.has(url.hostname) &&
          (url.pathname === "/" || url.pathname === "") &&
          !url.search &&
          !url.hash &&
          !url.username &&
          !url.password
        );
      }, "must be an http origin on loopback (127.0.0.1, localhost or [::1])"),
      /** Variables the app needs. A missing or empty one blocks the run before the app starts. */
      requiredEnv: z.array(EnvName).max(200).optional(),
    }),
    ready: z
      .strictObject({
        /** A path (or same-origin URL) that answers 2xx or 3xx once the app is ready. */
        url: z.string().max(2048).optional(),
        /** Or a TCP port on the app's host that accepts a connection once it's ready. */
        port: z.int().min(1).max(65535).optional(),
        timeoutMs: z
          .int()
          .min(100)
          .max(30 * 60_000),
      })
      .refine((ready) => (ready.url === undefined) !== (ready.port === undefined), {
        message: "must set exactly one of url and port",
      }),
    /** The app's whole environment, besides PATH. Every value is redacted from the result. */
    env: z
      .record(EnvName, z.string().max(MAX_ENV_VALUE).refine(noNul, NO_NUL))
      .refine(
        (env) => Object.keys(env).length <= MAX_ENV_VARIABLES,
        `must have at most ${MAX_ENV_VARIABLES} variables`,
      ),
    /**
     * The verify run's nonce (NIC-1398), from prepare. The runner doesn't use it: the run task's
     * executor copies it into the result it uploads.
     */
    nonce: z.string().max(128).optional(),
    /** A scenario document (see @lgtmoose/verify-scenarios). Each scenario is parsed on its own. */
    scenarios: z.unknown(),
    limits: z
      .strictObject({
        totalTimeoutMs: limit("totalTimeoutMs"),
        stepTimeoutMs: limit("stepTimeoutMs"),
        maxScreenshots: limit("maxScreenshots"),
        maxAppOutputBytes: limit("maxAppOutputBytes"),
        maxConsoleErrors: limit("maxConsoleErrors"),
        maxFailedRequests: limit("maxFailedRequests"),
      })
      .prefault({}),
  })
  // Checked here, with the rest of the input, so a bad ready URL is refused the same way whatever
  // else the input holds.
  .superRefine((input, ctx) => {
    if (input.ready.url !== undefined && readyUrlOf(input.app.baseUrl, input.ready.url) === null) {
      ctx.addIssue({
        code: "custom",
        path: ["ready", "url"],
        message: "must be a path or a URL on the app's origin",
      });
    }
  });

/** The ready URL, resolved against the app's origin, or null when it isn't on that origin. */
export function readyUrlOf(baseUrl: string, url: string): string | null {
  try {
    const base = new URL(baseUrl);
    const resolved = new URL(url, base);
    return resolved.origin === base.origin ? resolved.href : null;
  } catch {
    return null;
  }
}

export type RunnerInput = z.infer<typeof RunnerInputSchema>;
export type Command = z.infer<typeof Command>;

/**
 * The string values under `env` in an input, valid or not, so even an input that's refused
 * never has its values echoed. Only as many, and only as long, as a valid input may hold: the
 * redactor is built from these, and an env past the limits mustn't make building it slow or
 * fail. A refused input's errors never quote a value (see `NO_NUL`), so the values past the
 * limits have nothing to be redacted from.
 */
export function envValuesOf(raw: unknown): string[] {
  if (raw === null || typeof raw !== "object" || !("env" in raw)) return [];
  const env = raw.env;
  if (env === null || typeof env !== "object") return [];
  const values: string[] = [];
  for (const value of Object.values(env).slice(0, MAX_ENV_VARIABLES)) {
    if (typeof value === "string" && value.length <= MAX_ENV_VALUE) values.push(value);
  }
  return values;
}
