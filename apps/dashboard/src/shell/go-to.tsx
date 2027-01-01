import * as RadixDialog from "@radix-ui/react-dialog";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { api, errorText, SignedOut } from "../api.js";
import { isPlainClick, LocalLink } from "../components.js";
import type { Route } from "../format.js";
import { usePage } from "../page.js";
import type { RepoSummary, Run } from "../types.js";
import { placesFor, type Place, type PlaceGroup, type Searched } from "./go-to-results.js";
import { Icon } from "./icons.js";
import type { NavGroup } from "./nav.js";

/**
 * Go to: a search over the menu's pages, the repositories and the pull requests, opened by a
 * button or by Cmd+K on a Mac and Ctrl+K elsewhere.
 */

/** Whether the shortcut is Cmd+K: on a Mac, Ctrl+K deletes to the end of the line. */
const onMac = (): boolean => /Mac|iPhone|iPad|iPod/.test(window.navigator.platform);

/** The K key: by its letter, or by its place where the layout types no Latin letters. */
const isK = ({ key, code }: globalThis.KeyboardEvent): boolean =>
  key.toLowerCase() === "k" || (code === "KeyK" && key.length === 1 && key > "\u007f");

function isShortcut(event: globalThis.KeyboardEvent): boolean {
  const mac = onMac();
  return (
    isK(event) &&
    event.metaKey === mac &&
    event.ctrlKey !== mac &&
    !event.altKey &&
    !event.shiftKey &&
    !event.repeat &&
    !event.defaultPrevented
  );
}

/** Something already open over the page, which the shortcut leaves alone. */
const OPEN = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** Opens Go to: a field's shape in the menu, or an icon in the top bar. */
export function GoToButton({
  compact = false,
  onOpen,
}: {
  compact?: boolean;
  onOpen: () => void;
}): ReactNode {
  const mac = onMac();
  return (
    <button
      type="button"
      className={compact ? "btn btn--ghost btn--icon go-to-icon" : "go-to-button"}
      aria-label="Go to"
      aria-haspopup="dialog"
      aria-keyshortcuts={mac ? "Meta+K" : "Control+K"}
      title={`Go to (${mac ? "⌘K" : "Ctrl+K"})`}
      onClick={(event) => {
        // Safari doesn't focus a clicked button, and focus comes back to what had it.
        event.currentTarget.focus();
        onOpen();
      }}
    >
      <Icon name="search" />
      {compact ? undefined : (
        <>
          <span className="go-to-button__label">Go to…</span>
          <kbd>{mac ? "⌘K" : "Ctrl K"}</kbd>
        </>
      )}
    </button>
  );
}

/** What loading gave: what to search, or why there's none; undefined until then. */
type Loaded = { searched: Searched } | { error: string };

/** What the line under the field says: what's found, left out, loading or wrong. */
function statusOf(groups: readonly PlaceGroup[], loaded: Loaded | undefined): string {
  const count = groups.reduce((sum, { places }) => sum + places.length, 0);
  const cut = groups.filter(({ more }) => more > 0);
  const results = `${count} ${count === 1 ? "result" : "results"}`;
  if (loaded === undefined) {
    return `${count === 0 ? "" : `${results}. `}Loading repositories and pull requests…`;
  }
  const failed =
    "error" in loaded ? ` Couldn't load repositories and pull requests: ${loaded.error}` : "";
  if (count === 0) {
    return failed === ""
      ? "Nothing matches. For a pull request, type its repository and number, such as acme/api#12."
      : `Nothing matches.${failed}`;
  }
  const more = cut
    .map(({ label, places, more: left }) => {
      return ` The first ${places.length} of ${places.length + left} ${label.toLowerCase()}: type more to narrow them down.`;
    })
    .join("");
  return `${results}.${more}${failed}`;
}

/** In place of the latest pull requests: why there are none. A screen reader has the status line. */
function emptyNote(loaded: Loaded | undefined): string {
  if (loaded === undefined) return "Loading pull requests…";
  if ("error" in loaded) return `Couldn't load repositories and pull requests: ${loaded.error}`;
  return "No pull requests yet.";
}

/** The field and the places it finds. Mounted as Go to opens, so each time starts empty. */
function Search({
  menu,
  sections,
  parts,
  current,
  loaded,
  onDone,
}: {
  menu: readonly NavGroup[];
  sections: readonly Place[];
  parts: readonly Place[];
  current: string | undefined;
  loaded: Loaded | undefined;
  onDone: () => void;
}): ReactNode {
  const { navigate } = usePage();
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  /** The place chosen with the arrows or the pointer, by key: what loads later doesn't move it. */
  const [chosen, setChosen] = useState<string>();
  /** Opened before they loaded: their group keeps its height, so nothing under it moves. */
  const [reserved] = useState(loaded === undefined);
  const searched = loaded !== undefined && "searched" in loaded ? loaded.searched : undefined;
  const failed = loaded !== undefined && "error" in loaded;
  const groups = placesFor(
    text,
    menu,
    failed ? { repos: [], pulls: [] } : searched,
    current,
    sections,
    parts,
  );
  const places = groups.flatMap((group) => group.places);
  const empty = text.trim() === "";
  // The latest pull requests go first: until they're here, Enter would open something else.
  const first = empty && loaded === undefined ? undefined : places[0];
  const active: Place | undefined = places.find((place) => place.key === chosen) ?? first;
  const optionId = (place: Place) => `${id}-${places.indexOf(place)}`;

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active?.key]);

  const onKeyDown = (event: KeyboardEvent) => {
    // Enter and the arrows first choose what an input method offers. Safari sends that Enter once
    // the word has ended, no longer as composing: only its key code, 229, tells it apart.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (places.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const at = active === undefined ? -1 : places.indexOf(active);
      const next = event.key === "ArrowDown" ? at + 1 : Math.max(at, 0) - 1;
      setChosen(places.at(next % places.length)?.key);
    } else if (event.key === "Enter" && active !== undefined) {
      event.preventDefault();
      // Still held from opening Go to with its button.
      if (event.repeat) return;
      onDone();
      navigate(active.href);
    }
  };

  return (
    <>
      <div className="go-to__field">
        <Icon name="search" />
        <input
          type="text"
          role="combobox"
          aria-label="Go to a page, repository or pull request"
          aria-expanded={places.length > 0}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={active === undefined ? undefined : optionId(active)}
          placeholder="Page, repository or pull request"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="go"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setChosen(undefined);
          }}
          onKeyDown={onKeyDown}
        />
        <RadixDialog.Close className="btn btn--ghost btn--icon" aria-label="Close">
          <Icon name="close" />
        </RadixDialog.Close>
      </div>
      {/* Before anything is typed, only a screen reader needs the count. */}
      <p className={empty ? "sr-only" : "go-to__status"} role="status">
        {statusOf(groups, loaded)}
      </p>
      <div ref={list} id={`${id}-list`} className="go-to__list" role="listbox" aria-label="Results">
        {groups.map(({ label, places: listed, latest }) => (
          <div
            key={label}
            role="group"
            aria-label={label}
            className={latest === true && reserved ? "go-to__latest" : undefined}
          >
            <p className="go-to__heading" aria-hidden="true">
              {label}
            </p>
            {listed.length > 0 ? undefined : (
              <p className="go-to__note" aria-hidden="true">
                {emptyNote(loaded)}
              </p>
            )}
            {listed.map((place) => (
              <LocalLink
                key={place.key}
                id={optionId(place)}
                className="go-to__option"
                role="option"
                tabIndex={-1}
                aria-selected={place === active}
                href={place.href}
                // The field keeps focus.
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setChosen(place.key)}
                onClick={(event) => {
                  if (isPlainClick(event)) onDone();
                }}
              >
                <Icon name={place.icon} />
                <span>{place.label}</span>
              </LocalLink>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

/**
 * The dialog and its shortcut. The repositories and the latest runs load the first time it opens
 * and are kept while it's mounted: the router mounts one for each organization.
 */
export function GoTo({
  menu,
  sections,
  parts,
  route,
  open,
  onOpenChange,
}: {
  menu: readonly NavGroup[];
  /** The sections of Settings. */
  sections: readonly Place[];
  /** The parts of Contributors. */
  parts: readonly Place[];
  route: Route | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): ReactNode {
  const { reload } = usePage();
  const [loaded, setLoaded] = useState<Loaded>();
  const asked = useRef(false);
  const from = useRef<Element>(null);
  /** Whether it closed by going somewhere. */
  const went = useRef(false);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isShortcut(event) || (!open && document.querySelector(OPEN) !== null)) return;
      event.preventDefault();
      onOpenChange(!open);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  const load = useCallback(async (): Promise<void> => {
    asked.current = true;
    setLoaded(undefined);
    try {
      const [{ repos }, { runs }] = await Promise.all([
        api<{ repos: RepoSummary[] }>("/api/repos"),
        api<{ runs: Run[] }>("/api/runs"),
      ]);
      setLoaded({ searched: { repos: repos.map(({ repo }) => repo), pulls: runs } });
    } catch (error) {
      // Asked again the next time it opens.
      asked.current = false;
      // The router shows the sign-in page.
      if (error instanceof SignedOut) void reload();
      else setLoaded({ error: errorText(error) });
    }
  }, [reload]);

  useEffect(() => {
    if (open && !asked.current) void load();
  }, [open, load]);

  const current = route !== undefined && "repo" in route ? route.repo : undefined;
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        {/* Not Radix's own, whose scroll lock is a style the CSP would have to allow. */}
        <div className="go-to-overlay" />
        <RadixDialog.Content
          className="go-to"
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            from.current = document.activeElement;
            went.current = false;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // Settings gives a section the focus as it's gone to, which the dialog took back.
            const section = went.current
              ? document.querySelector<HTMLElement>(".settings-sections > section:not([hidden])")
              : null;
            if (section !== null) {
              section.focus({ preventScroll: true });
              return;
            }
            const back = from.current?.isConnected === true ? from.current : undefined;
            const to = back instanceof HTMLElement ? back : document.getElementById("main");
            to?.focus({ preventScroll: true });
            // Nothing had focus, or what had it is in a section of Settings that's hidden now.
            if (document.activeElement === document.body) {
              document.getElementById("main")?.focus({ preventScroll: true });
            }
          }}
        >
          <RadixDialog.Title className="sr-only">Go to</RadixDialog.Title>
          <Search
            menu={menu}
            sections={sections}
            parts={parts}
            current={current}
            loaded={loaded}
            onDone={() => {
              went.current = true;
              onOpenChange(false);
            }}
          />
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
