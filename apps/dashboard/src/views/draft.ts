import { useState } from "react";

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * A field's value over its stored one: what's typed while that differs, else the stored value, as
 * it is now. An edit is dropped once it equals the stored value, whichever of the two changed, so
 * a later change to the stored value shows instead of looking like an edit. Setting undefined
 * drops it too. `keep` is for a save whose answer was lost: what's stored isn't known, so an edit
 * stays one, whatever it equals, until it's set to undefined.
 */
export function useDraft<T>(
  stored: T,
): [value: T, edit: (value: T | undefined) => void, edited: boolean, keep: () => void] {
  const [draft, setDraft] = useState<{ value: T; kept: boolean }>();
  const edited = draft !== undefined && (draft.kept || !same(draft.value, stored));
  if (draft !== undefined && !edited) setDraft(undefined);
  const edit = (value: T | undefined) =>
    setDraft((now) => (value === undefined ? undefined : { value, kept: now?.kept === true }));
  const keep = () => setDraft((now) => now && { ...now, kept: true });
  return [edited ? draft.value : stored, edit, edited, keep];
}
