import type pg from "pg";

import { openGrant, sealGrant, type Grant } from "./seal.js";

/** A uuid in its usual form: the only person ids the person list has. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Each person's sign-in to each custom MCP source, on Postgres (NIC-1871). Grants are sealed with
 * `key` and bound to their person, their source and the source's MCP server URL in `servers`;
 * only the tool gateway and the sign-in flow hold the key. A grant that doesn't open is treated as
 * missing, so the person is asked to connect again. That includes every grant for a source whose
 * URL has changed since it was stored, so a token issued for one server is never sent to another,
 * and a source no longer in `servers`.
 */
export function createGrantStore(pool: pg.Pool, key: Buffer, servers: ReadonlyMap<string, URL>) {
  /** The opened grant, or undefined when it doesn't open or its source has no server now. */
  const open = (personId: string, source: string, sealed: Buffer): Grant | undefined => {
    const server = servers.get(source);
    return server === undefined ? undefined : openGrant(key, personId, source, server.href, sealed);
  };
  /** The sealed grant, for the source's server now. Throws for a source with no server. */
  const seal = (personId: string, source: string, grant: Grant): Buffer => {
    const server = servers.get(source);
    if (server === undefined) throw new RangeError(`No custom source is named ${source}.`);
    return sealGrant(key, personId, source, server.href, grant);
  };
  return {
    /** This person's grant for this source, or undefined when they haven't connected it. */
    async get(personId: string, source: string): Promise<Grant | undefined> {
      if (!UUID.test(personId)) return undefined;
      const result = await pool.query<{ sealed: Buffer }>(
        "select sealed from coworker_source_grants where person_id = $1::uuid and source = $2",
        [personId, source],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : open(personId, source, row.sealed);
    },

    /**
     * Stores this person's grant for this source, replacing the one they had. `slackUserId` is the
     * Slack account that connected it: deactivating that account deletes it (`deleteSlackUserGrants`).
     */
    async put(personId: string, source: string, slackUserId: string, grant: Grant): Promise<void> {
      if (!UUID.test(personId)) throw new RangeError("Not a person id");
      if (slackUserId === "") throw new RangeError("No Slack account");
      await pool.query(
        `insert into coworker_source_grants (person_id, source, slack_user_id, sealed)
         values ($1::uuid, $2, $3, $4)
         on conflict (person_id, source) do update
           set slack_user_id = excluded.slack_user_id, sealed = excluded.sealed, updated_at = now()`,
        [personId, source, slackUserId, seal(personId, source, grant)],
      );
    },

    /**
     * Stores `after` only while the stored grant is still `before`, and says whether it did. The
     * update matches the sealed bytes it read, so a grant deleted or replaced in between (a
     * disconnect, or connecting again) stays as it is.
     */
    async replace(personId: string, source: string, before: Grant, after: Grant): Promise<boolean> {
      if (!UUID.test(personId)) return false;
      const read = await pool.query<{ sealed: Buffer }>(
        "select sealed from coworker_source_grants where person_id = $1::uuid and source = $2",
        [personId, source],
      );
      const row = read.rows[0];
      if (row === undefined) return false;
      const stored = open(personId, source, row.sealed);
      if (stored === undefined || !sameGrant(stored, before)) return false;
      const result = await pool.query(
        `update coworker_source_grants set sealed = $3, updated_at = now()
         where person_id = $1::uuid and source = $2 and sealed = $4`,
        [personId, source, seal(personId, source, after), row.sealed],
      );
      return result.rowCount === 1;
    },

    /**
     * Deletes this person's grant for this source and returns it, so it can be revoked at the
     * source. `removed` is false when they had none; `grant` is undefined when the stored one
     * didn't open, as for a source whose URL has changed, which must not be sent its tokens.
     */
    async take(
      personId: string,
      source: string,
    ): Promise<
      { readonly removed: false } | { readonly removed: true; readonly grant: Grant | undefined }
    > {
      if (!UUID.test(personId)) return { removed: false };
      const result = await pool.query<{ sealed: Buffer }>(
        `delete from coworker_source_grants where person_id = $1::uuid and source = $2
         returning sealed`,
        [personId, source],
      );
      const row = result.rows[0];
      if (row === undefined) return { removed: false };
      return { removed: true, grant: open(personId, source, row.sealed) };
    },

    /**
     * Deletes every sign-in this Slack account connected, as when Slack says it was deactivated
     * (NIC-1919), and returns each with its source, so it can be revoked there. `grant` is
     * undefined for one that doesn't open, as for a source whose URL has changed or that is no
     * longer configured: it is only deleted, as `deleteSlackUserGrants` deletes it. With `source`,
     * only its sign-in to that source (NIC-2166).
     */
    async takeSlackUser(
      slackUserId: string,
      source?: string,
    ): Promise<{ readonly source: string; readonly grant: Grant | undefined }[]> {
      if (slackUserId === "") return [];
      const result = await pool.query<{ person_id: string; source: string; sealed: Buffer }>(
        `delete from coworker_source_grants where slack_user_id = $1${source === undefined ? "" : " and source = $2"}
         returning person_id, source, sealed`,
        source === undefined ? [slackUserId] : [slackUserId, source],
      );
      return result.rows.map((row) => ({
        source: row.source,
        grant: open(row.person_id, row.source, row.sealed),
      }));
    },

    /** The sources this person has connected, by name. */
    async sources(personId: string): Promise<string[]> {
      if (!UUID.test(personId)) return [];
      const result = await pool.query<{ source: string }>(
        "select source from coworker_source_grants where person_id = $1::uuid order by source",
        [personId],
      );
      return result.rows.map((row) => row.source);
    },
  };
}

export type GrantStore = ReturnType<typeof createGrantStore>;

/**
 * Deletes every sign-in this Slack account connected, as when Slack says it was deactivated
 * (NIC-1504, NIC-1871), and returns how many. Needs no grant key: nothing is opened, and the
 * sources aren't told.
 */
export async function deleteSlackUserGrants(pool: pg.Pool, slackUserId: string): Promise<number> {
  if (slackUserId === "") return 0;
  const result = await pool.query("delete from coworker_source_grants where slack_user_id = $1", [
    slackUserId,
  ]);
  return result.rowCount ?? 0;
}

/**
 * Deletes the sign-in this Slack account connected to one source, and returns whether there was
 * one: for a source no longer in the config (NIC-2149). Like `deleteSlackUserGrants`, it opens
 * nothing and doesn't tell the source.
 */
export async function deleteSlackUserGrant(
  pool: pg.Pool,
  slackUserId: string,
  source: string,
): Promise<boolean> {
  if (slackUserId === "") return false;
  const result = await pool.query(
    "delete from coworker_source_grants where slack_user_id = $1 and source = $2",
    [slackUserId, source],
  );
  return (result.rowCount ?? 0) > 0;
}

function sameGrant(a: Grant, b: Grant): boolean {
  return (
    a.accessToken === b.accessToken &&
    a.refreshToken === b.refreshToken &&
    a.expiresAt === b.expiresAt
  );
}

/** What a source needs from the grant store: this person's grant, read at each call. */
export type GrantLookup = Pick<GrantStore, "get">;
