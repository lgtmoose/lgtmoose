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
  type ReactNode,
} from "react";
import { isPlainClick, LocalLink } from "../components.js";
import { routePath, type SettingsSectionId } from "../format.js";
import { usePage } from "../page.js";

/**
 * The Settings page's sections: one shows at a time, each at its own address. The others stay on
 * the page, hidden, so what's typed in them is still there on the way back.
 */

export interface SettingsSection {
  id: SettingsSectionId;
  title: string;
  content: ReactNode;
}

/** What a form tells its section. */
interface Tell {
  /** Whether the form `form` has edits that aren't saved. */
  unsaved: (form: string, unsaved: boolean) => void;
  /** Why a change wasn't made. */
  problem: (text: string) => void;
}

const SectionContext = createContext<Tell>({
  unsaved: () => undefined,
  problem: () => undefined,
});

/**
 * Tells the section around it whether a form has unsaved edits, and why its last change wasn't
 * made, if it wasn't. The form still shows `problem` itself: the section repeats it only to
 * someone who has gone to another one since.
 */
export function useFormState(unsaved: boolean, problem: { text: string } | string = ""): void {
  const form = useId();
  const tell = useContext(SectionContext);
  useEffect(() => {
    tell.unsaved(form, unsaved);
    return () => tell.unsaved(form, false);
  }, [tell, form, unsaved]);
  useEffect(() => {
    const text = typeof problem === "string" ? problem : problem.text;
    if (text !== "") tell.problem(text);
  }, [tell, problem]);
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

function Section({
  section: { id, title, content },
  shown,
  onUnsaved,
  onProblem,
}: {
  section: SettingsSection;
  shown: boolean;
  onUnsaved: (section: SettingsSectionId, form: string, unsaved: boolean) => void;
  onProblem: (section: SettingsSectionId, text: string) => void;
}): ReactNode {
  const tell = useMemo<Tell>(
    () => ({
      unsaved: (form, unsaved) => onUnsaved(id, form, unsaved),
      problem: (text) => onProblem(id, text),
    }),
    [id, onUnsaved, onProblem],
  );
  return (
    <section id={`settings-${id}`} tabIndex={-1} aria-label={title} hidden={!shown}>
      <SectionContext value={tell}>{content}</SectionContext>
    </section>
  );
}

const addressOf = (section: SettingsSectionId): string => routePath({ page: "settings", section });

/**
 * The list of sections, as links, and the one the address names: the first when it names none, or
 * one this person doesn't have.
 */
export function SettingsSections({
  sections,
}: {
  sections: readonly SettingsSection[];
}): ReactNode {
  const { section: asked } = usePage();
  const shown = sections.find(({ id }) => id === asked) ?? sections[0];
  const id = shown?.id;
  const title = shown?.title;
  /** The forms with unsaved edits, and the section each is in. */
  const [forms, setForms] = useState<ReadonlyMap<string, SettingsSectionId>>(new Map());
  /** A change that wasn't made, by its section, when the answer came after leaving it. */
  const [problems, setProblems] = useState<Partial<Record<SettingsSectionId, string>>>({});
  const showing = useRef(id);

  const onUnsaved = useCallback((section: SettingsSectionId, form: string, unsaved: boolean) => {
    setForms((now) => {
      if (now.has(form) === unsaved) return now;
      const next = new Map(now);
      if (unsaved) next.set(form, section);
      else next.delete(form);
      return next;
    });
  }, []);
  const onProblem = useCallback((section: SettingsSectionId, text: string) => {
    if (section !== showing.current) setProblems((now) => ({ ...now, [section]: text }));
  }, []);

  const focusSection = () =>
    document.getElementById(`settings-${id}`)?.focus({ preventScroll: true });
  useLayoutEffect(() => {
    if (showing.current === id) return;
    showing.current = id;
    if (id === undefined) return;
    setProblems((now) => ({ ...now, [id]: undefined }));
    document.getElementById(`settings-${id}`)?.focus({ preventScroll: true });
  }, [id]);

  // Only the page knows which sections this person has, so the router can't name it.
  useEffect(() => {
    if (title !== undefined) document.title = `${title} · Settings · LGTMoose`;
  }, [title]);

  const missed = sections.filter((section) => problems[section.id] !== undefined);
  return (
    <>
      {missed.map((section) => (
        <div key={section.id} className="callout callout--danger" role="alert">
          <LocalLink href={addressOf(section.id)}>{section.title}</LocalLink>
          {": that didn't work."}
          <pre className="setting__error">{problems[section.id]}</pre>
        </div>
      ))}
      <div className="settings-layout">
        <nav className="settings-toc" aria-label="Settings sections">
          {sections.map((section) => {
            const current = section.id === id;
            return (
              <LocalLink
                key={section.id}
                className="settings-toc__link"
                href={addressOf(section.id)}
                current={current}
                onClick={(event) => {
                  // Following it would load the page again, without what's typed.
                  if (!current || !isPlainClick(event)) return;
                  event.preventDefault();
                  focusSection();
                }}
              >
                {section.title}
                {[...forms.values()].includes(section.id) ? (
                  <span className="settings-toc__unsaved" title="Unsaved changes">
                    <span className="sr-only"> (unsaved changes)</span>
                  </span>
                ) : undefined}
              </LocalLink>
            );
          })}
        </nav>
        <div className="settings-sections">
          {sections.map((section) => (
            <Section
              key={section.id}
              section={section}
              shown={section.id === id}
              onUnsaved={onUnsaved}
              onProblem={onProblem}
            />
          ))}
        </div>
      </div>
    </>
  );
}
