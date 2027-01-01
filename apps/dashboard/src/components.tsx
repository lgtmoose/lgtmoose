/**
 * The pieces every page is built from. Text is always a React text child, never parsed as HTML,
 * so finding titles and bodies (model output and PR text) can't inject markup or script. Nothing
 * in src/ builds HTML from a string; a test checks.
 */
import type { AnchorHTMLAttributes, InputHTMLAttributes, ReactNode, RefAttributes } from "react";
import { pullRequestUrl, routePath, type Route } from "./format.js";
import { usePage } from "./page.js";
import type { PriceWarning, SpendWarning } from "./types.js";

/** Only https: or same-page links; nothing that could run script. */
const SAFE_HREF = /^(https:\/\/|#|\/(?![\s/\\]))/;

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> &
  RefAttributes<HTMLAnchorElement> & {
    href: string;
    /** The link to the page now shown (`aria-current="page"`). */
    current?: boolean;
  };

/** A link, without its `href` when that isn't an https: or same-page one. */
export function A({ href, current, children, ...props }: LinkProps): ReactNode {
  return (
    <a
      {...props}
      href={SAFE_HREF.test(href) ? href : undefined}
      aria-current={current === true ? "page" : undefined}
    >
      {children}
    </a>
  );
}

/** A click that follows a link in this tab, not one that opens it elsewhere or was handled. */
export function isPlainClick(event: {
  button: number;
  defaultPrevented: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return (
    event.button === 0 &&
    !event.defaultPrevented &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

/** A link within the dashboard: the router shows its page without loading the document again. */
export function LocalLink({ onClick, ...props }: LinkProps): ReactNode {
  const { navigate } = usePage();
  return (
    <A
      {...props}
      onClick={(event) => {
        onClick?.(event);
        if (!isPlainClick(event)) return;
        event.preventDefault();
        navigate(props.href);
      }}
    />
  );
}

/** A link to another page of the dashboard; `current` for the one now shown. */
export function RouteLink({
  route,
  current,
  children,
}: {
  route: Route;
  current?: boolean;
  children: ReactNode;
}): ReactNode {
  return (
    <LocalLink href={routePath(route)} {...(current === undefined ? {} : { current })}>
      {children}
    </LocalLink>
  );
}

/** A pull request's link on GitHub, or its number alone when it isn't a valid one. */
export function PrLink({ repo, number }: { repo: string; number: number }): ReactNode {
  const url = pullRequestUrl(repo, number);
  return url === undefined ? (
    `#${number}`
  ) : (
    <A href={url} rel="noopener noreferrer">{`${repo}#${number}`}</A>
  );
}

/**
 * A table with a header row; each cell is a node or text. Rows are keyed by position: a page's
 * rows never change order while it's shown, since each load builds a new page.
 */
export function Table({
  headings,
  rows,
}: {
  headings: readonly string[];
  rows: readonly (readonly ReactNode[])[];
}): ReactNode {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {headings.map((heading, index) => (
              <th key={index}>{heading}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, row) => (
            <tr key={row}>
              {cells.map((cell, index) => (
                <td key={index}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** React's names for the HTML attributes `tokenInputAttributes` gives in their HTML spelling. */
const REACT_NAMES: Readonly<Record<string, string>> = {
  class: "className",
  autocomplete: "autoComplete",
  autocapitalize: "autoCapitalize",
  autocorrect: "autoCorrect",
  spellcheck: "spellCheck",
};

/**
 * An input's attributes, from their HTML spelling to React's props: `required: ""` (present in
 * HTML) is `required: true`, since React drops a boolean attribute whose value is "".
 */
export function inputProps(
  attributes: Record<string, string>,
): InputHTMLAttributes<HTMLInputElement> {
  const props: Record<string, string | boolean> = {};
  for (const [name, value] of Object.entries(attributes)) {
    if (name === "required") props.required = true;
    else props[REACT_NAMES[name] ?? name] = value;
  }
  return props;
}

/** What an owner should know about spend (NIC-2606), as warnings; nothing when there are none. */
export function SpendWarnings({ warnings }: { warnings: readonly SpendWarning[] }): ReactNode {
  return warnings.map((warning) => (
    <p
      key={warning.key}
      role="note"
      className="callout callout--warning"
      data-spend-warning={warning.key}
    >
      {warning.message}
    </p>
  ));
}

/** Each tier priced for another model (NIC-1501), as a warning; nothing when there are none. */
export function PriceWarnings({ warnings }: { warnings: readonly PriceWarning[] }): ReactNode {
  return warnings.map((warning) => (
    <p
      key={`${warning.providerId}.${warning.tier}`}
      role="note"
      className="callout callout--warning"
      data-price-warning={`${warning.providerId}.${warning.tier}`}
    >
      {warning.message}
    </p>
  ));
}
