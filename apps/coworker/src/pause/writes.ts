import type pg from "pg";

/** The `coworker_pauses` scope that turns every write off. */
const ALL_WRITES = "writes";

/** The `coworker_pauses` scope that turns one source's writes off. */
function sourceScope(source: string): string {
  return `${ALL_WRITES}:${source}`;
}

/** A source name as `coworker.sources` takes it: 2 to 32 lower-case letters. */
const SOURCE_NAME = /^[a-z]{2,32}$/;

/** What is off, and who turned it off. */
export interface WritesOff {
  /** Who turned every write off, when they are. */
  readonly all?: { readonly by: string; readonly at: Date } | undefined;
  /** The sources whose writes are off one by one, by name, with who turned each off. */
  readonly sources: ReadonlyMap<string, { readonly by: string; readonly at: Date }>;
}

/** The writes-off switch on Postgres (`coworker_pauses`). */
export interface WritesSwitch {
  /** What is off now. */
  state(): Promise<WritesOff>;
  /** Whether writes to `source` are off: every write, or that source's. */
  offFor(source: string): Promise<boolean>;
  /**
   * Turns writes off, everywhere or for one source, for the admin `by`. Returns false when they
   * were already off there, and keeps who turned them off first.
   */
  turnOff(by: string, source?: string): Promise<boolean>;
  /**
   * Turns writes back on, everywhere or for one source. Returns false when they weren't off there.
   * Turning every write on leaves a source turned off on its own still off.
   */
  turnOn(source?: string): Promise<boolean>;
}

/**
 * The writes-off switch (NIC-1900), stored beside the kill switch so every worker and chat endpoint
 * sees the same answer at once: a `writes` row turns every write off, a `writes:<source>` row one
 * source's. Reads, and the rest of the coworker, go on. Times come from the database's clock.
 *
 * Throws a RangeError for a source name `coworker.sources` couldn't hold.
 */
export function createWritesSwitch(pool: pg.Pool): WritesSwitch {
  const scopeOf = (source: string | undefined) => {
    if (source === undefined) return ALL_WRITES;
    if (!SOURCE_NAME.test(source)) throw new RangeError("not a source name");
    return sourceScope(source);
  };
  return {
    async state() {
      const { rows } = await pool.query<{ scope: string; paused_by: string; paused_at: Date }>(
        `select scope, paused_by, paused_at from coworker_pauses
         where scope = $1 or scope like $2
         order by scope`,
        [ALL_WRITES, `${ALL_WRITES}:%`],
      );
      let all: WritesOff["all"];
      const sources = new Map<string, { by: string; at: Date }>();
      for (const row of rows) {
        const entry = { by: row.paused_by, at: row.paused_at };
        if (row.scope === ALL_WRITES) all = entry;
        else sources.set(row.scope.slice(ALL_WRITES.length + 1), entry);
      }
      return { all, sources };
    },
    async offFor(source) {
      const { rowCount } = await pool.query(
        "select 1 from coworker_pauses where scope = $1 or scope = $2",
        [ALL_WRITES, scopeOf(source)],
      );
      return (rowCount ?? 0) > 0;
    },
    async turnOff(by, source) {
      const { rowCount } = await pool.query(
        "insert into coworker_pauses (scope, paused_by) values ($1, $2) on conflict (scope) do nothing",
        [scopeOf(source), by],
      );
      return rowCount === 1;
    },
    async turnOn(source) {
      const { rowCount } = await pool.query("delete from coworker_pauses where scope = $1", [
        scopeOf(source),
      ]);
      return rowCount === 1;
    },
  };
}
