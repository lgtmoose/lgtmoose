import { useState } from "react";
import { post, responseError } from "../api.js";
import { useChangeFailed } from "../page.js";

const sameIds = (ids: ReadonlySet<string>, list: readonly string[]): boolean =>
  ids.size === list.length && list.every((id) => ids.has(id));

export interface RulePacks {
  selected: ReadonlySet<string>;
  /** Whether there's something to save. */
  edited: boolean;
  toggle: (id: string, on: boolean) => void;
  save: () => Promise<void>;
}

/**
 * Picks and saves an organization's rule packs, on Settings and the Welcome page. They're saved as
 * a whole list, so a save says which list it started from, and the API refuses it when another one
 * is stored by then. The page then shows that one with what was ticked or unticked here done to it.
 */
export function useRulePacks({
  path,
  stored,
  onBusy,
  onStored,
  onSaved,
  say,
  refuse,
}: {
  path: string;
  /** The packs as the page last loaded them. */
  stored: readonly string[];
  onBusy: (busy: boolean) => void;
  /** The API has this list now. */
  onStored: (rulepacks: string[]) => void;
  /** A save's answer, with the page's new state. */
  onSaved: (body: Record<string, unknown>) => void;
  say: (text: string) => void;
  refuse: (why: string) => void;
}): RulePacks {
  const changeFailed = useChangeFailed();
  /** The packs picked, and the list they were picked from: another save can load a newer one. */
  const [draft, setDraft] = useState<{ from: readonly string[]; picked: ReadonlySet<string> }>();
  /** The lists sent by saves whose answer was lost: any of them may be the stored one by now. */
  const [lost, setLost] = useState<readonly ReadonlySet<string>[]>([]);
  const from = draft?.from ?? stored;
  const selected = draft?.picked ?? new Set(from);
  const edited = lost.length > 0 || !sameIds(selected, from);
  // As `useDraft`: a choice that's the stored one again is no edit.
  if (draft !== undefined && !edited) setDraft(undefined);

  async function send(was: readonly string[]): Promise<void> {
    /** It may have been stored all the same: what's ticked now stays to send. */
    const keep = () => {
      setLost((now) => [...now, selected]);
      setDraft({ from, picked: selected });
    };
    try {
      const res = await post(path, { rulepacks: [...selected], was });
      if (res.status === 409 && Array.isArray(res.body.rulepacks)) {
        const current = res.body.rulepacks as string[];
        onStored(current);
        // This page's own earlier save, whose answer was lost: nobody else's change to show.
        if (!sameIds(new Set(was), current) && lost.some((list) => sameIds(list, current))) {
          await send(current);
          return;
        }
        // Ticked or unticked here, since the page loaded or since a save whose answer was lost.
        const before = [new Set(from), ...lost];
        const changed = (id: string) => before.some((list) => list.has(id) !== selected.has(id));
        const mine = new Set(
          [...new Set([...current, ...selected])].filter((id) =>
            changed(id) ? selected.has(id) : current.includes(id),
          ),
        );
        setDraft({ from: current, picked: mine });
        setLost([]);
        refuse(
          sameIds(mine, current)
            ? "The rule packs were changed since this page loaded. This is the list now, and it has all your changes."
            : "The rule packs were changed since this page loaded, so yours weren't saved. This is the new list with your changes. Save again to keep them.",
        );
        return;
      }
      if (res.status >= 400) {
        if (res.status >= 500) keep();
        refuse(responseError(res.status, res.body, "Could not save rule packs"));
        return;
      }
      onSaved(res.body);
      setDraft(undefined);
      setLost([]);
      say("Saved default rule packs.");
    } catch (error) {
      await changeFailed(error, (why) => {
        keep();
        refuse(why);
      });
    }
  }

  return {
    selected,
    edited,
    toggle(id, on) {
      const picked = new Set(selected);
      if (on) picked.add(id);
      else picked.delete(id);
      setDraft({ from, picked });
    },
    async save() {
      onBusy(true);
      say("");
      try {
        await send(from);
      } finally {
        onBusy(false);
      }
    },
  };
}
