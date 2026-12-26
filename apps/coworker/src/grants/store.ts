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
  /** The stored bytes of this grant, or undefined when another or none is stored now. */
  const sealedAs = async (
    personId: string,
    source: string,
    grant: Grant,
  ): Promise<Buffer | undefined> => {
    const { rows } = await pool.query<{ sealed: Buffer }>(
      "select sealed from coworker_source_grants where person_id = $1::uuid and source = $2",
      [personId, source],
    );
    const sealed = rows[0]?.sealed;
    const stored = sealed === undefined ? undefined : open(personId, source, sealed);
    return stored !== undefined && sameGrant(stored, grant) ? sealed : undefined;
  };
  return {
    /**
     * This person's grant for this source, or undefined when this Slack account hasn't connected it.
     * A people entry is found by the email Slack shows now, so another account can take over the
     * address, and must not get the sign-in the first one made (NIC-2534).
     */
    async get(personId: string, source: string, slackUserId: string): Promise<Grant | undefined> {
      if (!UUID.test(personId)) return undefined;
      const result = await pool.query<{ sealed: Buffer }>(
        `select sealed from coworker_source_grants
         where person_id = $1::uuid and source = $2 and slack_user_id = $3`,
        [personId, source, slackUserId],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : open(personId, source, row.sealed);
    },

    /**
     * Stores this person's grant for this source, replacing the one they had. `slackUserId` is the
     * Slack account that connected it: only that account can use it (`get`), and deactivating it
     * deletes the grant (`deleteSlackUserGrants`).
     */
    async put(personId: string, source: string, slackUserId: string, grant: Grant): Promise<void> {
      if (!UUID.test(personId)) throw new RangeError("Not a person id");
      if (slackUserId === "") throw new RangeError("No Slack account");
      await pool.query(
        `insert into coworker_source_grants (person_id, source, slack_user_id, sealed)
         values ($1::uuid, $2, $3, $4)
         on conflict (person_id, source) do update
           set slack_user_id = excluded.slack_user_id, sealed = excluded.sealed, updated_at = now(),
             refreshing_until = null`,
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
      const sealed = await sealedAs(personId, source, before);
      if (sealed === undefined) return false;
      const result = await pool.query(
        `update coworker_source_grants set sealed = $3, updated_at = now(), refreshing_until = null
         where person_id = $1::uuid and source = $2 and sealed = $4`,
        [personId, source, seal(personId, source, after), sealed],
      );
      return result.rowCount === 1;
    },

    /**
     * Claims the refresh of this grant for `seconds` (NIC-2356). Returns the claim, or undefined
     * while another worker has it and once the stored grant is no longer `grant`. Storing the
     * refreshed grant ends the claim, as does `releaseRefresh`; a crashed worker's runs out.
     */
    async claimRefresh(
      personId: string,
      source: string,
      grant: Grant,
      seconds: number,
    ): Promise<string | undefined> {
      if (!UUID.test(personId)) return undefined;
      const sealed = await sealedAs(personId, source, grant);
      if (sealed === undefined) return undefined;
      const result = await pool.query<{ claim: string }>(
        `update coworker_source_grants
         set refreshing_until = now() + make_interval(secs => $4::double precision)
         where person_id = $1::uuid and source = $2 and sealed = $3
           and (refreshing_until is null or refreshing_until <= now())
         returning refreshing_until::text as claim`,
        [personId, source, sealed, seconds],
      );
      return result.rows[0]?.claim;
    },

    /** Ends this claim of a refresh that failed, and no other worker's. */
    async releaseRefresh(personId: string, source: string, claim: string): Promise<void> {
      if (!UUID.test(personId)) return;
      await pool.query(
        `update coworker_source_grants set refreshing_until = null
         where person_id = $1::uuid and source = $2 and refreshing_until = $3::timestamptz`,
        [personId, source, claim],
      );
    },

    /**
     * Deletes the grants for this source that this Slack account connected, under any person entry
     * (NIC-2166), and this person's, when `personId` is known. Returns them so they can be revoked
     * at the source: none when there were none, and undefined for one that didn't open, as for a
     * source whose URL has changed, which must not be sent its tokens. One statement, so a failure
     * leaves every grant in place.
     */
    async take(
      source: string,
      slackUserId: string,
      personId: string | undefined,
    ): Promise<(Grant | undefined)[]> {
      if (slackUserId === "") return [];
      const result = await pool.query<{ person_id: string; sealed: Buffer }>(
        `delete from coworker_source_grants
         where source = $1 and (slack_user_id = $2 or person_id = $3::uuid)
         returning person_id, sealed`,
        [source, slackUserId, personId !== undefined && UUID.test(personId) ? personId : null],
      );
      return result.rows.map((row) => open(row.person_id, source, row.sealed));
    },

    /**
     * Deletes every sign-in this Slack account connected, as when Slack says it was deactivated
     * (NIC-1919), and returns each with its source, so it can be revoked there. `grant` is
     * undefined for one that doesn't open, as for a source whose URL has changed or that is no
     * longer configured: it is only deleted, as `deleteSlackUserGrants` deletes it.
     */
    async takeSlackUser(
      slackUserId: string,
    ): Promise<{ readonly source: string; readonly grant: Grant | undefined }[]> {
      if (slackUserId === "") return [];
      const result = await pool.query<{ person_id: string; source: string; sealed: Buffer }>(
        `delete from coworker_source_grants where slack_user_id = $1
         returning person_id, source, sealed`,
        [slackUserId],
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

/** Whether two grants are the same: a source may refresh one and keep its access token. */
export function sameGrant(a: Grant, b: Grant): boolean {
  return (
    a.accessToken === b.accessToken &&
    a.refreshToken === b.refreshToken &&
    a.expiresAt === b.expiresAt
  );
}

/** What a source needs from the grant store: this person's grant, read at each call. */
export type GrantLookup = Pick<GrantStore, "get">;
