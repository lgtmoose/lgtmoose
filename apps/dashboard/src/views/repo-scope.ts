import { useState } from "react";

interface ScopedRepo {
  repo: string;
  enabled: boolean;
}

export interface RepoScope {
  enabled: (item: ScopedRepo) => boolean;
  toggle: (repo: string, on: boolean) => void;
  /** What a save sends: only these, since another owner may have changed the rest. */
  changed: ScopedRepo[];
  /** As a save's answer is lost: its repositories are sent again, whatever is stored. */
  keep: () => void;
  saved: () => void;
}

/** The repositories ticked or unticked and not saved yet, on Settings and the Welcome page. */
export function useRepoScope(stored: readonly ScopedRepo[]): RepoScope {
  const [draft, setDraft] = useState<Record<string, boolean>>({});
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  const changed = stored.flatMap(({ repo, enabled }) => {
    const wanted = draft[repo] ?? enabled;
    return wanted === enabled && !kept.has(repo) ? [] : [{ repo, enabled: wanted }];
  });
  // As `useDraft`: a choice that's the stored one again is no edit.
  if (Object.keys(draft).length > changed.length) {
    setDraft(Object.fromEntries(changed.map(({ repo, enabled }) => [repo, enabled])));
  }
  return {
    enabled: ({ repo, enabled }) => draft[repo] ?? enabled,
    toggle: (repo, on) => setDraft((now) => ({ ...now, [repo]: on })),
    changed,
    keep: () => setKept((now) => new Set([...now, ...changed.map(({ repo }) => repo)])),
    saved: () => {
      setDraft({});
      setKept(new Set());
    },
  };
}
