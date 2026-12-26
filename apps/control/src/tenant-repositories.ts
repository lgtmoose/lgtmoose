/** A repository as GitHub lists it for an installation. */
export interface ListedRepository {
  /** "owner/name". */
  repo: string;
  /** GitHub's ID, which a rename keeps. */
  githubRepoId?: number;
}

/** A tenant's repositories, lower case, as a scheduled pass uses them. */
export interface TenantRepositories {
  /**
   * Whether one GitHub lists is stored (`tenant_repositories`), on or off. Not when the name's row
   * is another repository's, which had the name before (NIC-2501): what's stored under it isn't
   * this one's. Undefined with none stored: all are allowed.
   */
  stored: ((listed: ListedRepository) => boolean) | undefined;
  /**
   * Those someone turned off (NIC-2511). A pass starts nothing on them, as the dispatcher doesn't,
   * but still lists them, to finish what was started before.
   */
  turnedOff: ReadonlySet<string>;
}

export function tenantRepositories(
  rows: readonly { repo: string; githubRepoId: number | null; enabled: boolean }[],
): TenantRepositories {
  const ids = new Map(rows.map((row) => [row.repo.toLowerCase(), row.githubRepoId]));
  const stored = ({ repo, githubRepoId }: ListedRepository) => {
    const id = ids.get(repo.toLowerCase());
    return id !== undefined && (id === null || githubRepoId === undefined || id === githubRepoId);
  };
  return {
    stored: rows.length === 0 ? undefined : stored,
    turnedOff: new Set(rows.flatMap((row) => (row.enabled ? [] : [row.repo.toLowerCase()]))),
  };
}
