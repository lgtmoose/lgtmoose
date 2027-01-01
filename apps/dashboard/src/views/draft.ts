import { useState } from "react";

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * A field's value over its stored one: what's typed while that differs, else the stored value, as
 * it is now. An edit is dropped once it equals the stored value, whichever of the two changed, so
 * a later change to the stored value shows instead of looking like an edit. Setting undefined
 * drops it too.
 */
export function useDraft<T>(
  stored: T,
): [value: T, edit: (value: T | undefined) => void, edited: boolean] {
  const [draft, setDraft] = useState<{ value: T }>();
  const edited = draft !== undefined && !same(draft.value, stored);
  if (draft !== undefined && !edited) setDraft(undefined);
  const edit = (value: T | undefined) => setDraft(value === undefined ? undefined : { value });
  return [edited ? draft.value : stored, edit, edited];
}
