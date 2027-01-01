/**
 * The dashboard's component kit: Radix primitives where a control needs behaviour (Select,
 * Switch, Toast), plain elements elsewhere, all styled by app.css with the LGTMoose tokens.
 * Text is always a React text child, as in components.tsx.
 */
import * as RadixSelect from "@radix-ui/react-select";
import * as RadixSwitch from "@radix-ui/react-switch";
import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefAttributes,
} from "react";

import { usePage } from "../page.js";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
};

/** A button; `type="button"` unless it says otherwise. */
export function Button({
  variant = "secondary",
  size = "md",
  className,
  type = "button",
  ...props
}: ButtonProps): ReactNode {
  const classes = ["btn", `btn--${variant}`, `btn--${size}`, className].filter(Boolean);
  return <button type={type} className={classes.join(" ")} {...props} />;
}

/** A single-line text field. */
export function TextField({
  className,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & RefAttributes<HTMLInputElement>): ReactNode {
  return (
    <input type="text" className={["field", className].filter(Boolean).join(" ")} {...props} />
  );
}

/**
 * A number field with its unit around it (`$`, `seconds`) and the range the browser offers;
 * the page still checks the range before sending.
 */
export function NumberField({
  prefix,
  suffix,
  className,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "prefix"> & {
  prefix?: string | undefined;
  suffix?: string | undefined;
}): ReactNode {
  return (
    <span className={["field-group", className].filter(Boolean).join(" ")}>
      {prefix === undefined ? undefined : <span className="field-group__unit">{prefix}</span>}
      <input type="number" className="field field--number" {...props} />
      {suffix === undefined ? undefined : <span className="field-group__unit">{suffix}</span>}
    </span>
  );
}

function Chevron(): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function Check(): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2.5 6.5 5 9l4.5-6" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

/**
 * A choice of `options` ({value, label}); `value` undefined shows the placeholder. Its list is drawn
 * outside the page, where hiding the section of Settings it's in doesn't hide it.
 */
export function Select({
  value,
  options,
  onChange,
  placeholder = "Choose…",
  disabled,
  label,
}: {
  value: string | undefined;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  label: string;
}): ReactNode {
  const { section } = usePage();
  return (
    <RadixSelect.Root
      // A new one as the section changes, such as with Back: one left open would stay up, and act.
      key={section}
      // Always controlled: "" shows the placeholder, so a reset to no value clears the field.
      value={value ?? ""}
      onValueChange={onChange}
      {...(disabled === undefined ? {} : { disabled })}
    >
      <RadixSelect.Trigger className="select" aria-label={label}>
        <RadixSelect.Value placeholder={placeholder} />
        <RadixSelect.Icon className="select__icon">
          <Chevron />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content className="menu" position="popper" sideOffset={4}>
          <RadixSelect.Viewport className="menu__viewport">
            {options.map((option) => (
              <RadixSelect.Item key={option.value} value={option.value} className="menu__item">
                <RadixSelect.ItemText>{option.label}</RadixSelect.ItemText>
                <RadixSelect.ItemIndicator className="menu__check">
                  <Check />
                </RadixSelect.ItemIndicator>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

/** An on/off switch, with "On" or "Off" beside it. */
export function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
}): ReactNode {
  return (
    <span className="switch-wrap">
      <RadixSwitch.Root
        className="switch"
        checked={checked}
        onCheckedChange={onChange}
        aria-label={label}
        {...(disabled === undefined ? {} : { disabled })}
      >
        <RadixSwitch.Thumb className="switch__thumb" />
      </RadixSwitch.Root>
      <span className="switch-wrap__state" aria-hidden="true">
        {checked ? "On" : "Off"}
      </span>
    </span>
  );
}

/**
 * A list of short values as tags: Enter or a comma adds what's typed, × or Backspace in an empty
 * field removes one. `pending` is the text not yet added, which the page adds when it saves.
 */
export function TagInput({
  tags,
  pending,
  onChange,
  max,
  disabled,
  label,
}: {
  tags: readonly string[];
  pending: string;
  /** The tags and the text not yet added, after a change to either. */
  onChange: (tags: string[], pending: string) => void;
  max?: number | undefined;
  disabled?: boolean;
  label: string;
}): ReactNode {
  const full = max !== undefined && tags.length >= max;
  const add = (): void => {
    const added = pending
      .split(",")
      .map((tag) => tag.trim())
      .filter((tag) => tag !== "" && !tags.includes(tag));
    onChange([...tags, ...added], "");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      add();
    } else if (event.key === "Backspace" && pending === "" && tags.length > 0) {
      onChange(tags.slice(0, -1), pending);
    }
  };
  return (
    <span className="tags" aria-disabled={disabled}>
      {tags.map((tag) => (
        <span key={tag} className="tag">
          {tag}
          <button
            type="button"
            className="tag__remove"
            aria-label={`Remove ${tag}`}
            disabled={disabled}
            onClick={() =>
              onChange(
                tags.filter((each) => each !== tag),
                pending,
              )
            }
          >
            ×
          </button>
        </span>
      ))}
      <input
        type="text"
        className="tags__input"
        aria-label={label}
        value={pending}
        disabled={disabled === true || full}
        placeholder={full ? `Up to ${max}` : "Add…"}
        onChange={(event) => onChange([...tags], event.target.value)}
        onKeyDown={onKeyDown}
      />
    </span>
  );
}

/** A badge's tone: neutral, or one for a state. */
export type BadgeTone = "neutral" | "accent" | "warning" | "danger";

/** A short label: neutral, or a tone for a state. */
export function Badge({
  tone = "neutral",
  title,
  children,
}: {
  tone?: BadgeTone;
  title?: string;
  children: string;
}): ReactNode {
  return (
    <span className={`badge badge--${tone}`} {...(title === undefined ? {} : { title })}>
      {children}
    </span>
  );
}

/** A raised panel with an optional heading and description. */
export function Card({
  title,
  description,
  hidden,
  children,
}: {
  title?: string;
  description?: string;
  hidden?: boolean;
  children: ReactNode;
}): ReactNode {
  return (
    <section className="card" hidden={hidden}>
      {title === undefined ? undefined : (
        <header className="card__header">
          <h2 className="card__title">{title}</h2>
          {description === undefined ? undefined : (
            <p className="card__description">{description}</p>
          )}
        </header>
      )}
      {children}
    </section>
  );
}

/** A page's title, what it's for, and its actions. */
export function PageHeader({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
}): ReactNode {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {description === undefined ? undefined : (
          <p className="page-header__description">{description}</p>
        )}
      </div>
      {children === undefined ? undefined : <div className="page-header__actions">{children}</div>}
    </header>
  );
}

/** What a page shows when it has nothing to list. */
export function EmptyState({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}): ReactNode {
  return (
    <div className="empty">
      <p className="empty__title">{title}</p>
      {children === undefined ? undefined : <p className="empty__body">{children}</p>}
    </div>
  );
}
