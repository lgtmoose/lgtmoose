import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { SignedOut, errorText, post } from "../api.js";
import { inputProps } from "../components.js";
import {
  authLabel,
  refillAfter,
  sameView,
  tokenInputAttributes,
  tokenRefusal,
  tokenSubmission,
} from "../format.js";
import { usePage, type PageControls } from "../page.js";
import type { ProviderForms } from "../types.js";
import { Button, TextField } from "../ui/kit.js";

/**
 * What the cards for your own credentials share: sending a change, and the form for one.
 *
 * Every change but a refused form ends with the page loaded again, so it always shows what's
 * stored, whatever was sent from here or another tab. The message about the change then goes in
 * the card it was made in, which is a new one after the load: `loadContributors` takes it.
 */

/** What a card says and focuses once the page has loaded again after a change made in it. */
export interface AfterChange {
  card: string;
  text: string;
  /** The `data-focus` of the control to go back to; the message itself without one. */
  focus?: string | undefined;
}

let after: AfterChange | undefined;

/** The last change's message, for the load that follows it to show, once. */
export function takeAfterChange(): AfterChange | undefined {
  const taken = after;
  after = undefined;
  return taken;
}

const currentLocation = () => `${window.location.pathname ?? "/"}${window.location.search ?? ""}`;

/**
 * Loads the page again and has the card say what happened, but only if the person is still where
 * they made the change: no other load ran meanwhile (a navigation away and back), and the page is
 * the same. Above the page instead, when the card isn't there again: the load failed.
 */
async function reloadAndSay(
  page: PageControls,
  sent: { renders: number; location: string },
  said: AfterChange,
): Promise<void> {
  const here = () => ({ renders: page.renders(), location: currentLocation() });
  const stayed = here().renders === sent.renders && here().location === sent.location;
  after = stayed ? said : undefined;
  await page.reload();
  if (takeAfterChange() !== undefined && sameView(sent, here())) page.notify(said.text);
}

/** Why the API refused, in its own words when it gave a reason: they never quote what was sent. */
function refusalText(code: number, body: Record<string, unknown>): string {
  if (typeof body.reason === "string") return body.reason;
  return tokenRefusal(code, typeof body.error === "string" ? body.error : undefined);
}

/** What's wrong with what was typed, and whether that's the account's name. */
export interface Refusal {
  text: string;
  name: boolean;
}

export type SendChange = (
  path: string,
  payload: Record<string, unknown>,
  /** What to say once it's done. */
  done: (body: Record<string, unknown>) => string,
  focus?: string,
) => Promise<Refusal | undefined>;

/**
 * Sends one change at a time from a card. Resolves to what's wrong with what was typed, for its
 * form to show with the text still there; anything else ends with the page loaded again.
 */
export function useSendChange(card: string): { busy: boolean; send: SendChange } {
  const page = usePage();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const send: SendChange = async (path, payload, done, focus) => {
    if (sending.current) return undefined;
    sending.current = true;
    setBusy(true);
    const sent = { renders: page.renders(), location: currentLocation() };
    try {
      const { status: code, body } = await post(path, payload);
      if (code === 200) {
        await reloadAndSay(page, sent, { card, text: done(body), focus });
      } else if (refillAfter(code)) {
        const name = /^(bad|account)-name/.test(String(body.error));
        return { text: refusalText(code, body), name };
      } else {
        const text = `${refusalText(code, body)} This shows what's stored now.`;
        await reloadAndSay(page, sent, { card, text });
      }
    } catch (error) {
      if (error instanceof SignedOut) {
        await page.reload();
        return undefined;
      }
      // Sent, but no answer: it may have been done all the same.
      const text = `The dashboard didn't answer (${errorText(error)}), so the change may or may not have been made. This shows what's stored now.`;
      await reloadAndSay(page, sent, { card, text });
    } finally {
      sending.current = false;
      setBusy(false);
    }
    return undefined;
  };
  return { busy, send };
}

/**
 * Goes back to the field a form's refusal is about, once it can take the focus: it's off while
 * the change is out, which drops the focus.
 */
export function useFocusRefused(
  busy: boolean,
  refused: Refusal | undefined,
  field: RefObject<HTMLInputElement | null>,
): void {
  useEffect(() => {
    if (!busy && refused !== undefined) field.current?.focus();
  }, [busy, refused, field]);
}

/**
 * A card's message about the last change made in it, at its top. Set once it's shown, so it's
 * read out, and focused when there's no control to go back to.
 */
export function CardStatus({ said }: { said: AfterChange | undefined }): ReactNode {
  const line = useRef<HTMLParagraphElement>(null);
  const [text, setText] = useState("");
  useEffect(() => {
    if (said === undefined) return;
    setText(said.text);
    const control = [...document.querySelectorAll<HTMLButtonElement>("button[data-focus]")].find(
      (button) => button.dataset.focus === said.focus && !button.disabled,
    );
    (control ?? line.current)?.focus();
  }, [said]);
  return (
    <p ref={line} role="status" tabIndex={-1} className="credential__status">
      {text}
    </p>
  );
}

/**
 * The form for one credential (NIC-1231): its kind when there's a choice, that kind's warning to
 * confirm, and the value. The value is only ever in the masked field, uncontrolled as a plain
 * field is, so it's never copied into React's state or the field's value attribute; the field is
 * cleared as soon as it's sent, and the API never sends it back.
 */
export function StoreForm({
  provider,
  save,
  busy,
  named = false,
  onSend,
  onCancel,
  children,
}: {
  provider: ProviderForms;
  /** The submit button's text. */
  save: string;
  busy: boolean;
  /** Whether it asks what to call the account. */
  named?: boolean;
  /** Sends it; resolves to what's wrong with it, if anything. */
  onSend: (payload: Record<string, unknown>) => Promise<Refusal | undefined>;
  onCancel?: (() => void) | undefined;
  /** More buttons, after the form's own. */
  children?: ReactNode;
}): ReactNode {
  const id = useId();
  // The auth method picked: the only one, or the first until another is chosen.
  const [method, setMethod] = useState(provider.forms[0]?.auth ?? "");
  const field = useRef<HTMLInputElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [problem, setProblem] = useState("");
  const [refused, setRefused] = useState<Refusal>();
  useFocusRefused(busy, refused, refused?.name === true && named ? nameField : field);
  const submit = async (token: string): Promise<void> => {
    const wrong = await onSend({
      token,
      auth: method,
      confirm: true,
      ...(name.trim() === "" ? {} : { name: name.trim() }),
    });
    if (wrong === undefined) return;
    // A refused paste goes back in the field, to fix rather than paste again.
    if (field.current !== null) field.current.value = token;
    setProblem(wrong.text);
    setRefused(wrong);
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const submission = tokenSubmission(field.current?.value ?? "", confirmed);
        if (!submission.send) {
          // The paste stays in the field: ticking the box shouldn't mean pasting it again.
          setProblem(submission.problem);
          return;
        }
        setProblem("");
        setRefused(undefined);
        // Sent: out of the page at once, whatever the API says.
        if (field.current !== null) field.current.value = "";
        void submit(submission.token);
      }}
    >
      {named ? (
        <div className="credential__name">
          <label htmlFor={`${id}-name`}>Name (optional, not shown to others in LGTMoose)</label>
          <TextField
            ref={nameField}
            id={`${id}-name`}
            value={name}
            maxLength={32}
            autoComplete="off"
            placeholder="Personal"
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
      ) : undefined}
      {provider.forms.length > 1 ? (
        <select
          aria-label="Kind of credential"
          value={method}
          disabled={busy}
          onChange={(event) => {
            // A new field for the new method: what was typed for the other one doesn't carry
            // over.
            setMethod(event.target.value);
            setConfirmed(false);
          }}
        >
          {provider.forms.map((entry) => (
            <option key={entry.auth} value={entry.auth}>
              {authLabel(entry.auth)}
            </option>
          ))}
        </select>
      ) : undefined}
      <p className="warning">
        {provider.forms.find((entry) => entry.auth === method)?.warning ?? ""}
      </p>
      <p className="muted">
        It's stored under your GitHub user ID and used only for your own pull requests.
      </p>
      {/* A masked text field, not a password one, so browsers don't offer to save it. */}
      <input
        key={method}
        ref={field}
        {...inputProps(tokenInputAttributes(method))}
        disabled={busy}
      />
      <label htmlFor={`${id}-confirm`}>
        <input
          type="checkbox"
          id={`${id}-confirm`}
          checked={confirmed}
          disabled={busy}
          onChange={(event) => setConfirmed(event.target.checked)}
        />{" "}
        I've read the warning, and my plan's or account's terms allow this use.
      </label>
      <div className="credential__actions">
        <Button type="submit" variant="primary" disabled={busy}>
          {save}
        </Button>
        {onCancel === undefined ? undefined : (
          <Button disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
        {children}
      </div>
      <p role="status" className="credential__status">
        {problem}
      </p>
    </form>
  );
}
