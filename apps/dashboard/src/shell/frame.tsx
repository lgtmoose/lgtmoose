import type { ReactNode } from "react";
import { RouteLink } from "../components.js";
import { routeTitle, type Route } from "../format.js";
import { Button, PageHeader } from "../ui/kit.js";
import { groupLabelOf, menuPageOf, PAGE_LABELS } from "./nav.js";

/**
 * What the router puts around every page: where it is, its tabs, and what shows while it loads or
 * when it can't.
 */

interface Crumb {
  label: string;
  /** The page it links to; none for a group's heading. */
  route?: Route;
}

function crumbsOf(route: Route): Crumb[] {
  if (route.page === "signed-out" || route.page === "extension") return [];
  const group = groupLabelOf(menuPageOf(route));
  const crumbs: Crumb[] = group === undefined ? [] : [{ label: group }];
  if (route.page === "bootstrap") {
    crumbs.push({ label: PAGE_LABELS.learnings, route: { page: "learnings", status: "pending" } });
  }
  if (
    (route.page !== "findings" && route.page !== "runs" && route.page !== "repos") ||
    route.repo === undefined
  ) {
    return [...crumbs, { label: PAGE_LABELS[route.page], route }];
  }
  const { page, repo } = route;
  const pr = route.page === "repos" ? undefined : route.pr;
  crumbs.push({ label: PAGE_LABELS[page], route: { page, repo: undefined } });
  crumbs.push({ label: repo, route: { page, repo } });
  if (pr !== undefined) crumbs.push({ label: `#${pr}`, route });
  return crumbs;
}

/** Where the page is: its group, and the pages above it as links. None for a page under nothing. */
export function Breadcrumbs({ route }: { route: Route }): ReactNode {
  const crumbs = crumbsOf(route);
  if (crumbs.length < 2) return undefined;
  return (
    <nav className="crumbs" aria-label="Breadcrumbs">
      <ol>
        {crumbs.map(({ label, route: to }, index) => {
          const last = index === crumbs.length - 1;
          return (
            <li key={index} {...(last ? { "aria-current": "page" as const } : {})}>
              {last || to === undefined ? label : <RouteLink route={to}>{label}</RouteLink>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** The pages that are tabs of one another: a repository's or pull request's, and Learnings'. */
function tabsOf(route: Route): { label: string; tabs: Route[] } | undefined {
  if (route.page === "learnings" || route.page === "bootstrap") {
    return {
      label: "Learnings",
      tabs: [{ page: "learnings", status: "pending" }, { page: "bootstrap" }],
    };
  }
  if (
    (route.page === "findings" || route.page === "runs" || route.page === "repos") &&
    route.repo !== undefined
  ) {
    const { repo } = route;
    const pr = route.page === "repos" ? undefined : route.pr;
    return {
      label: pr === undefined ? repo : `${repo}#${pr}`,
      tabs: [
        ...(pr === undefined ? [{ page: "repos" as const, repo }] : []),
        { page: "findings", repo, pr },
        { page: "runs", repo, pr },
      ],
    };
  }
  return undefined;
}

export function PageTabs({ route }: { route: Route }): ReactNode {
  const found = tabsOf(route);
  if (found === undefined) return undefined;
  return (
    <nav className="page-tabs" aria-label={found.label}>
      {found.tabs.map((tab) => (
        <RouteLink key={tab.page} route={tab} current={tab.page === route.page}>
          {tab.page === "repos" ? "Summary" : PAGE_LABELS[tab.page as keyof typeof PAGE_LABELS]}
        </RouteLink>
      ))}
    </nav>
  );
}

/**
 * The page's title and the outline of its content, while it loads. Hidden from screen readers.
 * `name` is the title of an extension's page, which its route doesn't say.
 */
export function PageSkeleton({
  route,
  name,
}: {
  route: Route;
  name?: string | undefined;
}): ReactNode {
  return (
    <div className="skeleton" aria-hidden="true">
      <p className="skeleton__title">{routeTitle(route) ?? name}</p>
      <div className="skeleton__line" />
      <div className="skeleton__block">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="skeleton__row" />
        ))}
      </div>
    </div>
  );
}

/** A page that didn't load, or threw while it rendered: why, and a button to load it again. */
export function PageError({
  title,
  message,
  onRetry,
}: {
  title: string | undefined;
  message: string;
  onRetry: () => void;
}): ReactNode {
  return (
    <>
      {title === undefined ? undefined : <PageHeader title={title} />}
      <div className="page-error">
        <h2 className="page-error__title">This page didn&apos;t load</h2>
        <p role="alert">{message}</p>
        <Button onClick={onRetry}>Try again</Button>
      </div>
    </>
  );
}
