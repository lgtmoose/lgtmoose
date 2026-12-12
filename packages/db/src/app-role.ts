import pg from "pg";

/**
 * The non-superuser, `NOBYPASSRLS` database login used by application workloads so PostgreSQL
 * enforces row-level security policies across all 28 tenant-owned tables (NIC-1560, NIC-1548).
 */
export const APP_ROLE = "lgtmoose_app";

export async function ensureAppRole(
  client: Pick<pg.Client, "query">,
  password: string,
  role = APP_ROLE,
): Promise<void> {
  if (password.length < 16) {
    throw new Error("The app's database password must be 16+ characters.");
  }
  const name = pg.escapeIdentifier(role);
  const secret = pg.escapeLiteral(password);
  const exists = await client.query("select 1 from pg_roles where rolname = $1", [role]);
  if (exists.rowCount === 0) {
    await client.query(
      `create role ${name} login nosuperuser nocreatedb nocreaterole nobypassrls password ${secret}`,
    );
  } else {
    await client.query(
      `alter role ${name} login nosuperuser nocreatedb nocreaterole nobypassrls password ${secret}`,
    );
  }
  await client.query(`revoke all on all tables in schema public from ${name}`);
  await client.query(`revoke all on all sequences in schema public from ${name}`);
  await client.query(`grant usage on schema public to ${name}`);
  await client.query(
    `grant select, insert, update, delete on all tables in schema public to ${name}`,
  );
  await client.query(`grant usage, select on all sequences in schema public to ${name}`);
  await client.query(`grant execute on function lgtmoose_current_tenant_id() to ${name}`);
  await client.query(`grant execute on function lgtmoose_claim_fix(uuid, text) to ${name}`);
  await client.query(
    `grant execute on function lgtmoose_decline_finding(uuid, text, text, boolean) to ${name}`,
  );
  await client.query(
    `grant execute on function lgtmoose_decline_finding(uuid, text, text) to ${name}`,
  );
}
