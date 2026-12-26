import pg from "pg";

/**
 * The database login the docker compose dashboard uses (NIC-1056). On AWS the dashboard Lambda
 * reads the database as the owner and the feedback report through an IAM grant on that one S3
 * key; here it gets a role with only what the dashboard store and the learning policy use:
 *
 * - reads of pull requests, findings, review runs, provider use and cooldowns, learnings and the
 *   spend ledger (NIC-1079, for the Usage page's spend against the caps);
 * - which pull requests are closed, for the list of those waiting on credentials (NIC-2558):
 *   SELECT of `tenant_id`, `repo`, `number` and `closed_at` on `pull_request_dispatches`;
 * - its own sessions in `dashboard_sessions` (create, read, delete);
 * - asking for a bootstrap from review history: INSERT and SELECT on `learning_bootstraps`, and
 *   reading `learning_bootstrap_items` (NIC-1080);
 * - approving or retiring a learning: UPDATE of `status`, `updated_at` and `retired_at` on
 *   `learnings`, and INSERT on `learning_events`. Whether a person may is decided by
 *   `approveLearning` and `forgetLearning` from what GitHub said at sign-in, as on AWS;
 * - which learnings weren't followed (NIC-1081): SELECT of `tenant_id`, `learning_id`, `type` and
 *   `created_at` on `learning_events`, not who did what;
 * - the feedback report, through the `dashboard_feedback_report` view of that one artifact, not
 *   the `artifacts` table, which holds transcripts and run data;
 * - each head's verification plan (NIC-1284), through the `dashboard_verify_plans` view of those
 *   artifacts only, for `lgtmoose plan`;
 * - answering a finding (NIC-1140): EXECUTE on `lgtmoose_claim_fix` and
 *   `lgtmoose_decline_finding`, SECURITY DEFINER functions that allow only those transitions on
 *   LGTMoose's own open or outdated findings. No write on `findings` or `finding_events`.
 * - runtime settings (NIC-1408): reading and changing the overrides in `settings`, and INSERT
 *   on `setting_events`, each change's record (no read, update or delete). Only an owner of an
 *   allowed org may change one, as `changeSetting` decides from GitHub.
 *
 * Nothing else: not the job queue, executions, artifacts, feedback rows or any delete but its
 * own sessions'. The runner calls this after the migrations, as `ensureGatewayRole`, so the
 * password from the compose `.env` and the grants are applied again on every start.
 */
export const DASHBOARD_ROLE = "lgtmoose_dashboard";
/** The one artifact the dashboard reads: the feedback report (`FEEDBACK_REPORT_KEY`). */
export const DASHBOARD_REPORT_VIEW = "dashboard_feedback_report";
/** The heads' verification plans (`VERIFY_PLAN_KEY_PATTERN`), the other artifacts it reads. */
export const DASHBOARD_VERIFY_PLAN_VIEW = "dashboard_verify_plans";

const READS = [
  "pull_requests",
  "findings",
  "review_runs",
  "provider_usage",
  "provider_cooldowns",
  "learnings",
  // A bootstrap's proposed learnings and their sources (NIC-1080).
  "learning_bootstrap_items",
  "spend_ledger",
  "active_contributors",
  "tenant_pool_allowances",
  "tenant_pool_sub_usage",
  "priority_review_queue",
] as const;

export async function ensureDashboardRole(
  client: Pick<pg.Client, "query">,
  password: string,
  options: { reportKey: string; role?: string },
): Promise<void> {
  if (password.length < 16) {
    throw new Error("The dashboard's database password must be 16+ characters.");
  }
  const role = options.role ?? DASHBOARD_ROLE;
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
  // A view runs with its owner's rights: the role reads this row of `artifacts` and no other,
  // scoped explicitly to the active tenant (`lgtmoose_current_tenant_id()`).
  await client.query(
    `create or replace view ${DASHBOARD_REPORT_VIEW} as
       select body, updated_at from artifacts
       where key = ${pg.escapeLiteral(options.reportKey)}
         and tenant_id = lgtmoose_current_tenant_id()`,
  );
  await client.query(
    `create or replace view ${DASHBOARD_VERIFY_PLAN_VIEW} as
       select key, body from artifacts
       where key like 'runs/heads/%/verify-plan.json'
         and tenant_id = lgtmoose_current_tenant_id()`,
  );
  await client.query(`revoke all on all tables in schema public from ${name}`);
  await client.query(`revoke all on all sequences in schema public from ${name}`);
  await client.query(`grant usage on schema public to ${name}`);
  for (const table of READS) await client.query(`grant select on table ${table} to ${name}`);
  await client.query(`grant select, insert, delete on table dashboard_sessions to ${name}`);
  await client.query(`grant update (status, updated_at, retired_at) on table learnings to ${name}`);
  await client.query(`grant insert on table learning_events to ${name}`);
  // Asking for a bootstrap from review history (NIC-1080): a new row, and reading them. The
  // control task and the reconciler run it; the dashboard can't change one once asked.
  await client.query(`grant select, insert on table learning_bootstraps to ${name}`);
  // Runtime settings (NIC-1408): the overrides, read for the effective config and changed by
  // owners. Changes take an advisory lock, which needs no grant.
  await client.query(`grant select, insert, update, delete on table settings to ${name}`);
  await client.query(`grant insert on table setting_events to ${name}`);
  await client.query(
    `grant select, insert, update (status, s3_key, row_counts, error, completed_at, expires_at) on table tenant_exports to ${name}`,
  );
  await client.query(
    `grant select, insert, update (status, confirmed_by, confirmed_at, cancelled_at, purged_at, last_error, receipt, updated_at) on table tenant_deletions to ${name}`,
  );
  await client.query(
    `grant select, insert, update, delete on table tenant_byo_credentials to ${name}`,
  );
  await client.query(
    `grant select, insert, update, delete on table tenant_ticket_credentials to ${name}`,
  );
  await client.query(`grant select, insert, update on table tenant_members to ${name}`);
  // What the learnings page counts (NIC-1081): which learning, what happened, and when. Not who.
  await client.query(
    `grant select (tenant_id, learning_id, type, created_at) on table learning_events to ${name}`,
  );
  // Whether a finding raised in shadow mode was answered since (NIC-1141): its events' kind,
  // time, and whether a person was behind one (`human`). Not who, nor what they said.
  await client.query(
    `grant select (tenant_id, finding_id, type, human, created_at) on table finding_events to ${name}`,
  );
  // Which pull requests are closed, for those waiting on credentials (NIC-2558): not the rest of
  // the dispatcher's record, such as who paused one.
  await client.query(
    `grant select (tenant_id, repo, number, closed_at) on table pull_request_dispatches to ${name}`,
  );
  await client.query(`grant select on table ${DASHBOARD_REPORT_VIEW} to ${name}`);
  await client.query(`grant select on table ${DASHBOARD_VERIFY_PLAN_VIEW} to ${name}`);
  await client.query(`grant execute on function lgtmoose_current_tenant_id() to ${name}`);
  // Answering a finding (NIC-1140): only through these two functions (migrations 0026 and 0028), which
  // allow one transition each on LGTMoose's own open or outdated findings and write its event.
  // No write on `findings` or `finding_events` itself. Whether a person may answer is decided
  // from GitHub before they're called.
  await client.query(`grant execute on function lgtmoose_claim_fix(uuid, text) to ${name}`);
  await client.query(
    `grant execute on function lgtmoose_decline_finding(uuid, text, text, boolean) to ${name}`,
  );
  // The three-argument version (migration 0028 keeps it for one release, NIC-1203), for a
  // dashboard still on the old code during a deploy. It never lets the author decline.
  await client.query(
    `grant execute on function lgtmoose_decline_finding(uuid, text, text) to ${name}`,
  );
}
