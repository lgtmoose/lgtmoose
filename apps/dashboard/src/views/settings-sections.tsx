import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { isPlainClick, LocalLink } from "../components.js";
import { hasWords, routePath, wordsOf, type SettingsSectionId } from "../format.js";
import { usePage } from "../page.js";
import { Card, TextField } from "../ui/kit.js";

/**
 * The Settings page's sections: one shows at a time, each at its own address. The others stay on
 * the page, hidden, so what's typed in them is still there on the way back.
 */

export interface SettingsSection {
  id: SettingsSectionId;
  title: string;
  content: ReactNode;
  /**
   * What search looks in: each thing it can find here, by its names and help. A card hides by the
   * same ones, so what's counted is what's shown.
   */
  texts: readonly string[];
}

/** Some cards of a section, and what search looks in to find each. */
export type Cards = Pick<SettingsSection, "texts" | "content">;

/** What a card says it's for. */
export interface CardText {
  title: string;
  description: string;
  /** The names of its fields, when search can't find them one by one. */
  fields?: string;
}

export const cardText = ({ title, description, fields = "" }: CardText): string =>
  `${title} ${description} ${fields}`;

/** Whether search finds a text in the section around it; everything when nothing is searched. */
const SearchContext = createContext<(text: string) => boolean>(() => true);
export const useSearch = (): ((text: string) => boolean) => useContext(SearchContext);

/** Whether search hides what's in it. */
export const HiddenContext = createContext(false);

/** A card, hidden while search finds none of `texts` in it: its own words, if left out. */
export function FoundCard({
  texts,
  children,
  ...card
}: CardText & { texts?: readonly string[]; children: ReactNode }): ReactNode {
  const found = useSearch();
  const hidden = !(texts ?? [cardText(card)]).some(found);
  return (
    <HiddenContext value={hidden}>
      <Card title={card.title} description={card.description} hidden={hidden}>
        {children}
      </Card>
    </HiddenContext>
  );
}

/** What a form tells its section. */
interface Tell {
  /** Whether the form `form` has edits that aren't saved. */
  unsaved: (form: string, unsaved: boolean) => void;
  /** Why the form's last change wasn't made, and whether search hides the form. */
  problem: (form: string, text: string, hidden: boolean) => void;
  /** That's over: the form is asking again, or its change is made. */
  solved: (form: string) => void;
}

const SectionContext = createContext<Tell>({
  unsaved: () => undefined,
  problem: () => undefined,
  solved: () => undefined,
});

/**
 * Tells the section around it whether a form has unsaved edits, and why its last change wasn't
 * made, if it wasn't. The form still shows `problem` itself: the section repeats it only to
 * someone who can't see the form any more.
 */
export function useFormState(unsaved: boolean, problem: { text: string } | string = ""): void {
  const form = useId();
  const tell = useContext(SectionContext);
  const hidden = useContext(HiddenContext);
  const hiddenNow = useRef(hidden);
  useLayoutEffect(() => {
    hiddenNow.current = hidden;
  }, [hidden]);
  useEffect(() => {
    tell.unsaved(form, unsaved);
    return () => tell.unsaved(form, false);
  }, [tell, form, unsaved]);
  useEffect(() => {
    const text = typeof problem === "string" ? problem : problem.text;
    if (text === "") return;
    tell.problem(form, text, hiddenNow.current);
    return () => tell.solved(form);
  }, [tell, form, problem]);
}

/** `useFormState` for a form that isn't a component of its own. */
export function FormState({
  unsaved,
  problem,
}: {
  unsaved: boolean;
  problem?: { text: string } | undefined;
}): ReactNode {
  useFormState(unsaved, problem);
  return undefined;
}

const addressOf = (section: SettingsSectionId): string => routePath({ page: "settings", section });

function Section({
  section: { id, title, content },
  shown,
  words,
  onFollow,
  onUnsaved,
  onProblem,
  onSolved,
}: {
  section: SettingsSection;
  shown: boolean;
  /** What's searched for, if anything is. */
  words: readonly string[];
  onFollow: (event: MouseEvent, section: SettingsSectionId) => void;
  onUnsaved: (section: SettingsSectionId, form: string, unsaved: boolean) => void;
  onProblem: (section: SettingsSectionId, form: string, text: string, hidden: boolean) => void;
  onSolved: (form: string) => void;
}): ReactNode {
  const tell = useMemo<Tell>(
    () => ({
      unsaved: (form, unsaved) => onUnsaved(id, form, unsaved),
      problem: (form, text, hidden) => onProblem(id, form, text, hidden),
      solved: onSolved,
    }),
    [id, onUnsaved, onProblem, onSolved],
  );
  const found = useCallback((text: string) => hasWords(`${title} ${text}`, words), [title, words]);
  return (
    <section id={`settings-${id}`} tabIndex={-1} aria-label={title} hidden={!shown}>
      {words.length === 0 ? undefined : (
        <h2 className="settings-found">
          <LocalLink href={addressOf(id)} onClick={(event) => onFollow(event, id)}>
            {title}
          </LocalLink>
        </h2>
      )}
      <SectionContext value={tell}>
        <SearchContext value={found}>{content}</SearchContext>
      </SectionContext>
    </section>
  );
}

/** A change that wasn't made. */
interface Problem {
  section: SettingsSectionId;
  text: string;
}

const resultsText = (count: number, text: string): string => {
  if (count === 0) return `Nothing here matches “${text.trim()}”.`;
  return `${count} ${count === 1 ? "result" : "results"}`;
};

/**
 * A search over every section; the list of them, as links; and the one the address names: the
 * first when it names none, or one this person doesn't have. A search shows what it finds in each
 * section in its place, and the last section again once it's empty.
 */
export function SettingsSections({
  sections,
}: {
  sections: readonly SettingsSection[];
}): ReactNode {
  const { section: named, sectionAsked: asked } = usePage();
  const section = sections.find(({ id }) => id === named) ?? sections[0];
  const id = section?.id;
  const title = section?.title;
  const [query, setQuery] = useState("");
  const words = useMemo(() => wordsOf(query), [query]);
  const searching = words.length > 0;
  const results = sections.map((one) => ({
    id: one.id,
    count: one.texts.filter((text) => hasWords(`${one.title} ${text}`, words)).length,
  }));
  const shown = new Set(
    searching ? results.flatMap((one) => (one.count === 0 ? [] : [one.id])) : [id],
  );
  /** The forms with unsaved edits, and the section each is in. */
  const [forms, setForms] = useState<ReadonlyMap<string, SettingsSectionId>>(new Map());
  /** The changes that weren't made, by their form, when it can't be seen. */
  const [problems, setProblems] = useState<ReadonlyMap<string, Problem>>(new Map());
  const showing = useRef(shown);
  useLayoutEffect(() => {
    showing.current = shown;
  });

  const onUnsaved = useCallback((one: SettingsSectionId, form: string, unsaved: boolean) => {
    setForms((now) => {
      if (now.has(form) === unsaved) return now;
      const next = new Map(now);
      if (unsaved) next.set(form, one);
      else next.delete(form);
      return next;
    });
  }, []);
  const onProblem = useCallback(
    (one: SettingsSectionId, form: string, text: string, hidden: boolean) => {
      if (!hidden && showing.current.has(one)) return;
      setProblems((now) => new Map(now).set(form, { section: one, text }));
    },
    [],
  );
  const onSolved = useCallback((form: string) => {
    setProblems((now) => new Map([...now].filter(([one]) => one !== form)));
  }, []);

  // A section's whole content is shown: what's wrong in it is under its form.
  useLayoutEffect(() => {
    if (!searching) {
      setProblems((now) => new Map([...now].filter(([, { section: one }]) => one !== id)));
    }
  }, [id, searching]);

  /** The section focus is on its way to, once it's shown. */
  const following = useRef<SettingsSectionId>(undefined);
  const before = useRef({ id, asked });
  useLayoutEffect(() => {
    // Asked for from elsewhere, such as the menu or Go to, though it may be the one shown.
    if (before.current.id !== id || before.current.asked !== asked) {
      before.current = { id, asked };
      following.current = id;
      setQuery("");
    }
    if (following.current === undefined || searching) return;
    document.getElementById(`settings-${following.current}`)?.focus({ preventScroll: true });
    following.current = undefined;
  }, [id, asked, searching]);

  /** A section's link, when it's the one shown already: its address may not name it. */
  const onFollow = (event: MouseEvent, to: SettingsSectionId) => {
    if (to !== id || !isPlainClick(event)) return;
    event.preventDefault();
    if (searching) {
      following.current = to;
      setQuery("");
      window.scrollTo(0, 0);
    } else document.getElementById(`settings-${to}`)?.focus({ preventScroll: true });
  };

  // Only the page knows which sections this person has, so the router can't name it.
  useEffect(() => {
    if (title !== undefined) document.title = `${title} · Settings · LGTMoose`;
  }, [title]);

  const missed = sections.flatMap((one) =>
    [...problems].flatMap(([form, { section: of, text }]) =>
      of === one.id ? [{ form, text, id: one.id, title: one.title }] : [],
    ),
  );
  return (
    <>
      {missed.map((one) => (
        <div key={one.form} className="callout callout--danger" role="alert">
          <LocalLink href={addressOf(one.id)} onClick={(event) => onFollow(event, one.id)}>
            {one.title}
          </LocalLink>
          {": that didn't work."}
          <pre className="setting__error">{one.text}</pre>
        </div>
      ))}
      <div role="search" className="settings-search">
        <TextField
          type="search"
          aria-label="Search settings"
          placeholder="Search settings"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || query === "" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            setQuery("");
          }}
        />
        <p className="muted" role="status">
          {searching
            ? resultsText(
                results.reduce((sum, { count }) => sum + count, 0),
                query,
              )
            : undefined}
        </p>
      </div>
      <div className="settings-layout">
        <nav className="settings-toc" aria-label="Settings sections">
          {sections.map((one) => (
            <LocalLink
              key={one.id}
              className="settings-toc__link"
              href={addressOf(one.id)}
              current={!searching && one.id === id}
              onClick={(event) => onFollow(event, one.id)}
            >
              {one.title}
              {[...forms.values()].includes(one.id) ? (
                <span className="settings-toc__unsaved" title="Unsaved changes">
                  <span className="sr-only"> (unsaved changes)</span>
                </span>
              ) : undefined}
            </LocalLink>
          ))}
        </nav>
        <div className="settings-sections">
          {sections.map((one) => (
            <Section
              key={one.id}
              section={one}
              shown={shown.has(one.id)}
              words={words}
              onFollow={onFollow}
              onUnsaved={onUnsaved}
              onProblem={onProblem}
              onSolved={onSolved}
            />
          ))}
        </div>
      </div>
    </>
  );
}
