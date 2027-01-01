import * as RadixTooltip from "@radix-ui/react-tooltip";
import { useId, type ReactNode } from "react";
import { LocalLink } from "../components.js";
import { visibleExtensionNavItems, type DashboardExtension } from "../extensions.js";
import {
  legacyHashToPath,
  routePath,
  routeTitle,
  safeRootPath,
  SETTINGS_SECTIONS,
  settingsTitle,
  type Route,
} from "../format.js";
import type { Me } from "../types.js";
import type { Place } from "./go-to-results.js";
import { Icon, type IconName } from "./icons.js";

/** One link of the menu. */
export interface NavItem {
  key: string;
  label: string;
  href: string;
  icon: IconName;
  current: boolean;
}

/** Links that belong together, under a heading; the first group has none. */
export interface NavGroup {
  label?: string;
  items: NavItem[];
}

type MenuPage = Exclude<Route["page"], "bootstrap" | "extension" | "signed-out">;

/** A page's name in the menu and the breadcrumbs. */
export const PAGE_LABELS: Readonly<Record<MenuPage | "bootstrap", string>> = {
  overview: "Overview",
  welcome: "Welcome",
  runs: "Runs",
  findings: "Findings",
  learnings: "Learnings",
  repos: "Repositories",
  usage: "Usage",
  acceptance: "Acceptance",
  contributors: "Contributors",
  settings: "Settings",
  bootstrap: "Learn from history",
};

/** The pages by group. */
const GROUPS: readonly { label?: string; pages: readonly MenuPage[] }[] = [
  { pages: ["overview", "welcome"] },
  { label: "Reviews", pages: ["runs", "findings", "learnings", "repos"] },
  { label: "Insights", pages: ["usage", "acceptance"] },
  { label: "Organization", pages: ["contributors", "settings"] },
];

/** The menu page a route is under: Learn from history is a tab of Learnings. */
export function menuPageOf(route: Route): Route["page"] {
  return route.page === "bootstrap" ? "learnings" : route.page;
}

/** The heading a page's link is under, if any. */
export function groupLabelOf(page: Route["page"]): string | undefined {
  return GROUPS.find((group) => (group.pages as readonly string[]).includes(page))?.label;
}

/** The address of a menu page: unfiltered, and for Learnings the ones waiting. */
function menuPath(page: MenuPage): string {
  if (page === "learnings") return routePath({ page, status: "pending" });
  if (page === "findings" || page === "runs") return routePath({ page, repo: undefined });
  return routePath({ page });
}

/** An owner of the active organization, or of any allowed one where there's no active one. */
export function isActiveOwner(me: Me): boolean {
  return me.activeRole === undefined ? me.ownerOrgs.length > 0 : me.activeRole === "owner";
}

/**
 * The menu for a person: Welcome only with several tenants, Settings only for an owner, who can
 * change them, and the extensions' links last. `route` is the page shown, for the current link.
 */
export function navGroups(
  me: Me,
  extensions: readonly DashboardExtension[],
  route: Route | undefined,
): NavGroup[] {
  const shows = (page: MenuPage): boolean => {
    if (page === "welcome") return me.multiTenant === true;
    return page === "settings" ? isActiveOwner(me) : true;
  };
  const current = route === undefined ? undefined : menuPageOf(route);
  const groups: NavGroup[] = GROUPS.map((group) => ({
    ...(group.label === undefined ? {} : { label: group.label }),
    items: group.pages.filter(shows).map((page) => ({
      key: page,
      label: PAGE_LABELS[page],
      href: menuPath(page),
      icon: page,
      current: page === current,
    })),
  }));
  const added = visibleExtensionNavItems(extensions, me).map(
    ({ extensionId, item, pathname }): NavItem => ({
      key: `${extensionId}:${item.id}`,
      label: item.label,
      href: legacyHashToPath(item.href) ?? safeRootPath(item.href) ?? safeRootPath(pathname) ?? "/",
      icon: "extension",
      current: route?.page === "extension" && route.path === pathname,
    }),
  );
  return added.length === 0 ? groups : [...groups, { label: "More", items: added }];
}

/** The parts of Contributors that Go to offers by name: an owner's has two, unless not set up. */
export function contributorPlaces(me: Me, team = true): Place[] {
  const routes: Route[] = [
    { page: "contributors" },
    ...(team && isActiveOwner(me) ? [{ page: "contributors", view: "team" } as const] : []),
  ];
  return routes.map((route) => ({
    key: `place:${routePath(route)}`,
    label: routeTitle(route) ?? "",
    href: routePath(route),
    icon: "contributors",
  }));
}

/**
 * The sections of Settings that Go to offers: an owner's, as the menu's Settings is, and those
 * every owner has. Ignored overrides and Other are there only when something is in them.
 */
export function settingsPlaces(me: Me): Place[] {
  if (!isActiveOwner(me)) return [];
  const cloud = me.multiTenant === true;
  return SETTINGS_SECTIONS.filter(
    (id) => id !== "ignored" && id !== "other" && (cloud || id !== "repositories"),
  ).map((section) => ({
    key: `settings:${section}`,
    label: settingsTitle(section, { keys: cloud }),
    href: routePath({ page: "settings", section }),
    icon: "settings",
  }));
}

function ItemLink({ item, collapsed }: { item: NavItem; collapsed: boolean }): ReactNode {
  const link = (
    <LocalLink href={item.href} current={item.current} className="nav__link">
      <Icon name={item.icon} />
      <span className="nav__label">{item.label}</span>
    </LocalLink>
  );
  if (!collapsed) return link;
  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{link}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content className="tooltip" side="right" sideOffset={8}>
          {item.label}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
}

function Group({ group, collapsed }: { group: NavGroup; collapsed: boolean }): ReactNode {
  const id = useId();
  const links = group.items.map((item) => (
    <ItemLink key={item.key} item={item} collapsed={collapsed} />
  ));
  if (group.label === undefined) return <div className="nav__group">{links}</div>;
  return (
    <div className="nav__group" role="group" aria-labelledby={id}>
      <p id={id} className="nav__heading">
        {group.label}
      </p>
      {links}
    </div>
  );
}

/** The menu's links. Collapsed to icons, each shows its name beside it on hover and on focus. */
export function NavLinks({
  groups,
  collapsed = false,
}: {
  groups: readonly NavGroup[];
  collapsed?: boolean;
}): ReactNode {
  return (
    <RadixTooltip.Provider delayDuration={200}>
      {groups.map((group) => (
        <Group key={group.label ?? ""} group={group} collapsed={collapsed} />
      ))}
    </RadixTooltip.Provider>
  );
}
