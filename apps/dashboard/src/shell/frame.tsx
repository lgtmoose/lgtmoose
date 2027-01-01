import type { ReactNode } from "react";
import { RouteLink } from "../components.js";
import { count, routePath, routeTitle, type Route } from "../format.js";
import { Badge, Button, PageHeader } from "../ui/kit.js";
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

/** The pages that are tabs of one another: a repository's or pull request's, Learnings' and Contributors'. */
function tabsOf(route: Route, team: boolean): { label: string; tabs: Route[] } | undefined {
  if (route.page === "contributors" && team) {
    return {
      label: "Contributors",
      tabs: [{ page: "contributors" }, { page: "contributors", view: "team" }],
    };
  }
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

/** A tab's text; `team`: how many of the team need to store credentials. */
function tabText(tab: Route, team: number): ReactNode {
  if (tab.page === "repos") return "Summary";
  if (tab.page !== "contributors") return PAGE_LABELS[tab.page as keyof typeof PAGE_LABELS];
  if (tab.view === undefined || team === 0) return routeTitle(tab);
  return (
    <>
      {routeTitle(tab)}{" "}
      <Badge tone="warning">{`${count(team)} ${team === 1 ? "needs" : "need"} attention`}</Badge>
    </>
  );
}

const isCurrent = (tab: Route, route: Route): boolean =>
  tab.page === "contributors" && route.page === "contributors"
    ? tab.view === route.view
    : tab.page === route.page;

/** `team`: for an owner whose Contributors page shows one, how many need to store credentials. */
export function PageTabs({ route, team }: { route: Route; team?: number | undefined }): ReactNode {
  const found = tabsOf(route, team !== undefined);
  if (found === undefined) return undefined;
  return (
    <nav className="page-tabs" aria-label={found.label}>
      {found.tabs.map((tab) => (
        <RouteLink key={routePath(tab)} route={tab} current={isCurrent(tab, route)}>
          {tabText(tab, team ?? 0)}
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
