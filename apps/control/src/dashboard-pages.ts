/**
 * The dashboard's own pages, by path, besides the overview at `/`. Docker compose's server and the
 * CloudFront function (`SpaPathRewrite` in infra/cdk) serve index.html for each. A page that an
 * extension adds isn't here: the server doesn't know those.
 */
export const DASHBOARD_PAGES: ReadonlySet<string> = new Set([
  "/welcome",
  "/repos",
  "/findings",
  "/runs",
  "/learnings",
  "/bootstrap",
  "/usage",
  "/acceptance",
  "/contributors",
  "/settings",
  "/signed-out",
]);

/** A page's path without the slash it may end with, or undefined when it isn't one of ours. */
export function dashboardPage(pathname: string): string | undefined {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return DASHBOARD_PAGES.has(path) ? path : undefined;
}

/** The longest address kept: the sign-in cookie holds it, and browsers drop one over 4 KB. */
export const MAX_RETURN_LENGTH = 2000;

/**
 * Where sign-in returns to (NIC-2716): the address asked for, when it's one of `DASHBOARD_PAGES`,
 * else undefined, for the overview. The path in the answer comes from that list and the query is
 * encoded again, so the browser always stays on the dashboard, whatever was asked.
 */
export function signInReturn(asked: string | undefined): string | undefined {
  if (asked === undefined || asked.length > MAX_RETURN_LENGTH) return undefined;
  // `#/findings` is how links were written before the dashboard had paths.
  const address = asked.startsWith("#/") ? asked.slice(1) : asked;
  const at = address.indexOf("?");
  const page = dashboardPage(at === -1 ? address : address.slice(0, at));
  // Back on the sign-in page, a signed-in person would see it again.
  if (page === undefined || page === "/signed-out") return undefined;
  const query = at === -1 ? "" : new URLSearchParams(address.slice(at + 1)).toString();
  const returned = query === "" ? page : `${page}?${query}`;
  return returned.length > MAX_RETURN_LENGTH ? undefined : returned;
}
