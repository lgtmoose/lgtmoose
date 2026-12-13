const entries = new Map<string, unknown>();

/** Data cached per account. Each screen reads the entries of the active account. */
export const cache = {
  get<T>(accountId: string, key: string): T | undefined {
    return entries.get(`${accountId}:${key}`) as T | undefined;
  },
  set(accountId: string, key: string, value: unknown): void {
    entries.set(`${accountId}:${key}`, value);
  },
};
