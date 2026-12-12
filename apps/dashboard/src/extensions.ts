import type { ReactNode } from "react";
import type { Me } from "./types.js";

/** Navigation link registered by a dashboard extension. */
export interface DashboardNavItem {
  id: string;
  label: string;
  href: string;
  requiresOwner: boolean;
}

/** Route descriptor matching an extension's API endpoints. */
export interface DashboardExtensionRoute {
  method: string;
  path: string;
  ownerOnly: boolean;
}

/**
 * Extension hook for downstream dashboard distributions.
 * Self-hosted builds pass no extensions so behavior remains identical.
 */
export interface DashboardExtension {
  id: string;
  navItems: readonly DashboardNavItem[];
  matchesRoute(pathname: string): boolean;
  routes?: readonly DashboardExtensionRoute[];
  loadPage(pathname: string, me: Me, search?: string): Promise<ReactNode>;
}

/** Extracts the normalized leading-slash pathname from a hash or route string. */
export function normalizeExtensionPathname(hashOrPath: string): string {
  const withoutHash = hashOrPath.replace(/^#/, "");
  const [rawPath = ""] = withoutHash.split("?", 2);
  if (rawPath === "" || rawPath === "/") return "/";
  return rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
}

/** Filters extension nav items based on whether the signed-in user is an org owner. */
export function visibleExtensionNavItems(
  extensions: readonly DashboardExtension[],
  me: Pick<Me, "ownerOrgs">,
): { extensionId: string; item: DashboardNavItem; pathname: string }[] {
  const isOwner = me.ownerOrgs.length > 0;
  const visible: { extensionId: string; item: DashboardNavItem; pathname: string }[] = [];
  for (const extension of extensions) {
    for (const item of extension.navItems) {
      if (item.requiresOwner && !isOwner) continue;
      visible.push({
        extensionId: extension.id,
        item,
        pathname: normalizeExtensionPathname(item.href),
      });
    }
  }
  return visible;
}
