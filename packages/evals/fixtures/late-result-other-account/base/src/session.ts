import { useSyncExternalStore } from "react";

let activeAccountId = "";
const listeners = new Set<() => void>();

/** The account the user is looking at. The account switcher changes it at any time. */
export function getActiveAccountId(): string {
  return activeAccountId;
}

export function switchAccount(id: string): void {
  activeAccountId = id;
  for (const listener of listeners) listener();
}

export function useActiveAccountId(): string {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getActiveAccountId,
  );
}
