import type { Draft, SaveDraft } from "./draft.js";

export interface Autosave {
  /** Call on every edit: the draft is saved once edits stop for `delayMs`. */
  changed(draft: Draft): void;
  /** Drops a save that hasn't happened yet, such as when the editor closes. */
  cancel(): void;
}

export function createAutosave(save: SaveDraft, delayMs: number): Autosave {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return {
    changed(draft) {
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        save(draft);
      }, delayMs);
    },
    cancel,
  };
}
