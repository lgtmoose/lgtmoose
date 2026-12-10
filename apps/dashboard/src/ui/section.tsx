import type { ReactNode } from "react";

/**
 * A titled part of a page: a heading, what it shows, and its list or table. Unlike a Card it
 * draws no box of its own, since the tables and empty states inside it already have one.
 */
export function Section({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** Buttons beside the heading. */
  actions?: ReactNode;
  children: ReactNode;
}): ReactNode {
  return (
    <section className="section">
      <header className="section__header">
        <div>
          <h2 className="section__title">{title}</h2>
          {description === undefined ? undefined : (
            <p className="section__description">{description}</p>
          )}
        </div>
        {actions === undefined ? undefined : <div className="section__actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}
