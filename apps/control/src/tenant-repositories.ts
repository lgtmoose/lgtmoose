/** A tenant's repositories, lower case, as a scheduled pass uses them. */
export interface TenantRepositories {
  /** Those stored (`tenant_repositories`), on or off. Undefined with none stored: all are allowed. */
  stored: ReadonlySet<string> | undefined;
  /**
   * Those someone turned off (NIC-2511). A pass starts nothing on them, as the dispatcher doesn't,
   * but still lists them, to finish what was started before.
   */
  turnedOff: ReadonlySet<string>;
}

export function tenantRepositories(
  rows: readonly { repo: string; enabled: boolean }[],
): TenantRepositories {
  const names = (of: typeof rows) => new Set(of.map((row) => row.repo.toLowerCase()));
  return {
    stored: rows.length === 0 ? undefined : names(rows),
    turnedOff: names(rows.filter((row) => !row.enabled)),
  };
}
