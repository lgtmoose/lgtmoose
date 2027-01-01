import { createContext, useContext } from "react";
import { errorText, SignedOut } from "./api.js";
import type { SettingsSectionId } from "./format.js";

/**
 * What a page can ask of the router around it. Each load replaces the page with a new one, so a
 * page's own state (a reason being typed, a disabled button) lasts until the next load.
 */
export interface PageControls {
  /** Navigates to another dashboard path via History pushState without a full reload. */
  navigate: (to: string) => void;
  /** Changes the address of the page shown, without a load or a step in the browser's history. */
  replace: (to: string) => void;
  /** Loads the current location again, as a navigation would; resolves once it's done. */
  reload: () => Promise<void>;
  /** How many loads have started: a page's own load tells whether another ran meanwhile. */
  renders: () => number;
  /** Shows a message above the page now shown, until the next load replaces it. */
  notify: (message: string) => void;
  /** The section of Settings the address names, which changes without a load. */
  section?: SettingsSectionId | undefined;
  /** Changes each time a section is gone to, even the one shown already. */
  sectionAsked?: number | undefined;
}

const PageContext = createContext<PageControls>({
  navigate: () => undefined,
  replace: () => undefined,
  reload: () => Promise.resolve(),
  renders: () => 0,
  notify: () => undefined,
});

export const PageProvider = PageContext.Provider;

export function usePage(): PageControls {
  return useContext(PageContext);
}

/**
 * For a change whose request threw: shows the sign-in if the session has ended, else `say`s why.
 * Every form here uses it, since a `SignedOut` has nothing to say itself.
 */
export function useChangeFailed(): (
  error: unknown,
  say: (why: string) => Promise<void> | void,
) => Promise<void> {
  const { reload } = usePage();
  return async (error, say) => {
    await (error instanceof SignedOut ? reload() : say(errorText(error)));
  };
}
