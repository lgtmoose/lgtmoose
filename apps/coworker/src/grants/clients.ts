import type pg from "pg";

import type { SourceClient } from "./oauth.js";
import { openValue, sealValue } from "./seal.js";

/**
 * What a source's client registration is bound to. A person id is a uuid, so a grant's binding
 * never starts with `client`. The server's URL is in it: a source pointed at another server
 * registers again.
 */
function clientBinding(source: string, serverUrl: string): string {
  return `client\n${source}\n${serverUrl}`;
}

function asSourceClient(value: unknown): SourceClient | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const client = record.client as Record<string, unknown> | undefined;
  const metadata = record.metadata as Record<string, unknown> | undefined;
  if (
    typeof record.authorizationServerUrl !== "string" ||
    typeof metadata !== "object" ||
    metadata === null ||
    typeof client !== "object" ||
    client === null ||
    typeof client.client_id !== "string"
  ) {
    return undefined;
  }
  return value as SourceClient;
}

/**
 * The coworker's client registration at each custom source's authorization server, on Postgres
 * (NIC-1871), sealed with the grant key because it can hold a client secret. One row per source.
 */
export function createSourceClientStore(pool: pg.Pool, key: Buffer) {
  return {
    /** The registration for this source at this server, or undefined if it has none yet. */
    async get(source: string, serverUrl: string): Promise<SourceClient | undefined> {
      const result = await pool.query<{ sealed: Buffer }>(
        "select sealed from coworker_source_clients where source = $1 and server_url = $2",
        [source, serverUrl],
      );
      const row = result.rows[0];
      return row === undefined
        ? undefined
        : asSourceClient(openValue(key, clientBinding(source, serverUrl), row.sealed));
    },

    /** Stores the registration for this source, replacing any earlier one. */
    async put(source: string, serverUrl: string, client: SourceClient): Promise<void> {
      await pool.query(
        `insert into coworker_source_clients (source, server_url, sealed) values ($1, $2, $3)
         on conflict (source) do update
           set server_url = excluded.server_url, sealed = excluded.sealed, updated_at = now()`,
        [source, serverUrl, sealValue(key, clientBinding(source, serverUrl), client)],
      );
    },
  };
}

export type SourceClientStore = ReturnType<typeof createSourceClientStore>;
