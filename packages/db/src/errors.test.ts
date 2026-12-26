import { inspect } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { redactByoError } from "./byo-credentials.js";
import {
  logLineOf,
  printUncaughtErrors,
  printableError,
  withPrintableErrors,
  withoutQueryParams,
} from "./errors.js";

const client = new PGlite();
const db = drizzle(client);
/** Holds a newline, the word the parameters start with, and what looks like a stack frame. */
const FAKE = "FAKE-ONE\nparams: FAKE-TWO\n    at FAKE-THREE (x.ts:1:1)";

beforeAll(async () => {
  await client.exec("create table t(id text primary key, n int, body bytea)");
  await client.query("insert into t values($1, 1)", [FAKE]);
}, 60_000);
afterAll(() => client.close());
afterEach(() => void vi.restoreAllMocks());

async function failure(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("it didn't fail");
}

const duplicate = () => sql`insert into t values(${FAKE}, 2, ${Buffer.from(FAKE)})`;
const QUERY = "Failed query: insert into t values($1, 2, $2)";
const REASON = 'duplicate key value violates unique constraint "t_pkey"';

/** Real errors, as drizzle and the driver raise them. */
const shapes: [string, () => Promise<Error>][] = [
  ["a failed query", () => failure(() => db.execute(duplicate()))],
  ["one in a transaction", () => failure(() => db.transaction((tx) => tx.execute(duplicate())))],
  [
    "one wrapped twice",
    async () => {
      const error = await failure(() => db.execute(duplicate()));
      return new Error(`not stored: ${error.message}`, {
        cause: new Error("the write failed", { cause: error }),
      });
    },
  ],
  [
    "the driver's own",
    () => failure(() => client.query("insert into t values($1, 2, $2)", [FAKE, Buffer.from(FAKE)])),
  ],
];

describe("what is printed of a database error (NIC-2504)", () => {
  for (const [name, raise] of shapes) {
    it(`never holds a value of ${name}`, async () => {
      const error = await raise();
      // It's there before: in the message, the parameters or Postgres's detail.
      expect(inspect(error, { depth: 10 })).toContain("FAKE");
      const clean = printableError(error) as Error;
      const printed = [
        inspect(clean, { depth: 10, showHidden: true }),
        JSON.stringify(clean),
        String(clean.stack),
        logLineOf("failed", { error, text: error.message, nested: { stack: [error.stack] } }),
      ].join("\n");
      expect(printed).not.toContain("FAKE");
      expect(printed).not.toContain(Buffer.from("FAKE").toString("hex"));
      // What helps to find the cause stays.
      expect(printed).toContain(REASON);
      expect(printed).toContain("23505");
      expect(clean).toBeInstanceOf(Error);
      if (name !== "the driver's own") expect(printed).toContain(QUERY);
    });
  }

  it("keeps the frames of the stack", async () => {
    const clean = printableError(await failure(() => db.execute(duplicate()))) as Error;
    expect(clean.message).toBe(QUERY);
    expect(clean.stack?.startsWith(`Error: ${QUERY}\n    at `)).toBe(true);
  });

  it("cuts at the first `params:` after the query, also in clipped text and in JSON", () => {
    const text = `${QUERY}\nparams: ${FAKE}`;
    expect(withoutQueryParams(text)).toBe(QUERY);
    expect(withoutQueryParams(text.slice(0, 60))).toBe(QUERY);
    expect(withoutQueryParams(JSON.stringify(text))).toBe(`"${QUERY}`);
    expect(redactByoError(text)).toBe(QUERY);
  });

  it("leaves everything else as it is", () => {
    expect(withoutQueryParams("Bad params: a, b")).toBe("Bad params: a, b");
    expect(withoutQueryParams(QUERY)).toBe(QUERY);
    const other = Object.assign(new Error("no answer", { cause: new Error("ECONNRESET") }), {
      code: "E1",
    });
    expect(printableError(other)).toBe(other);
    expect(printableError("text")).toBe("text");
    expect(JSON.parse(logLineOf("done", { n: 1, list: ["a", null], none: undefined }))).toEqual({
      message: "done",
      n: 1,
      list: ["a", null],
    });
  });

  it("covers what a Lambda handler throws, keeping its name", async () => {
    const named = await failure(() => db.execute(duplicate()));
    named.name = "Lgtmoose.Example";
    const handler = withPrintableErrors(async (ok: boolean) => {
      if (!ok) throw named;
      return "done";
    });
    expect(await handler(true)).toBe("done");
    const thrown = await failure(() => handler(false));
    expect(thrown.name).toBe("Lgtmoose.Example");
    expect(inspect(thrown, { depth: 10 })).not.toContain("FAKE");
  });

  it("covers an uncaught error, which still ends the process with 1", async () => {
    const on = vi.spyOn(process, "on").mockReturnThis();
    const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
    const print = vi.spyOn(console, "error").mockReturnValue(undefined);
    printUncaughtErrors();
    expect(on.mock.calls[0]?.[0]).toBe("uncaughtException");
    const listener = on.mock.calls[0]?.[1] as (error: unknown) => void;
    listener(await failure(() => db.execute(duplicate())));
    expect(inspect(print.mock.calls, { depth: 10 })).toContain(QUERY);
    expect(inspect(print.mock.calls, { depth: 10 })).not.toContain("FAKE");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
