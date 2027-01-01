import {
  Component,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { SignedOut, api, errorText, post } from "./api.js";
import { isPlainClick, RouteLink } from "./components.js";
import type {
  DashboardExtension,
  DashboardExtensionRoute,
  DashboardNavItem,
} from "./extensions.js";
import { legacyHashToPath, parseRoute, routeTitle, signInHref, type Route } from "./format.js";
import { PageProvider, type PageControls } from "./page.js";
import { Breadcrumbs, PageError, PageSkeleton, PageTabs } from "./shell/frame.js";
import { GoTo, GoToButton } from "./shell/go-to.js";
import { AccountMenu, OrgSwitcher } from "./shell/menus.js";
import {
  isActiveOwner,
  navGroups,
  NavLinks,
  settingsPlaces,
  contributorPlaces,
  type NavGroup,
} from "./shell/nav.js";
import { CollapseButton, Drawer, useCollapsed } from "./shell/sidebar.js";
import type { ByoAlert, Me } from "./types.js";
import { ThemeToggle } from "./ui/theme.js";
import { Acceptance, loadAcceptance } from "./views/acceptance.js";
import { BootstrapPage, loadBootstrap } from "./views/bootstrap.js";
import { byoKindLabel } from "./views/byo-keys.js";
import { ContributorsPage, loadContributors } from "./views/contributors.js";
import { needAttention } from "./views/credential-status.js";
import { Findings, loadFindings } from "./views/findings.js";
import { Learnings, loadLearnings } from "./views/learnings.js";
import { loadOverview, Overview } from "./views/overview.js";
import { loadPullRequestRuns } from "./views/pull-request.js";
import { loadRepos, Repos } from "./views/repos.js";
import { loadRepository, Repository } from "./views/repository.js";
import { loadRuns, Runs } from "./views/runs.js";
import { loadSettings, SettingsPage } from "./views/settings.js";
import { SignIn } from "./views/sign-in.js";
import { loadUsage, Usage } from "./views/usage.js";
import { loadWelcome, WelcomePage } from "./views/welcome.js";

export type { DashboardExtension, DashboardExtensionRoute, DashboardNavItem };

/**
 * The dashboard (NIC-840): an overview (NIC-1502), open findings, review runs, learnings, provider
 * usage and acceptance for the repositories the signed-in person can see. The URL pathname and query
 * name the page (`parseRoute`); every API call goes to /api on this same origin.
 */

function readLocation(): string {
  const pathname = window.location.pathname || "/";
  const search = window.location.search || "";
  return `${pathname}${search}`;
}

/** Loads a signed-in page's data, then the page built from it. */
async function loadPage(
  route: Exclude<Route, { page: "signed-out" }>,
  me: Me,
  extensions: readonly DashboardExtension[],
  onByoAlerts: (alerts: ByoAlert[]) => void,
  onTeam: (needAttention: number | undefined) => void,
): Promise<ReactNode> {
  const owner = isActiveOwner(me);
  switch (route.page) {
    // Not awaited: the page shows what has arrived.
    case "overview":
      return <Overview loads={loadOverview()} me={me} owner={owner} />;
    case "welcome":
      return <WelcomePage state={await loadWelcome()} />;
    case "findings": {
      const { repo, pr } = route;
      const [reply, runs] = await Promise.all([
        loadFindings(repo, pr),
        repo === undefined || pr === undefined ? undefined : loadPullRequestRuns(repo, pr),
      ]);
      return (
        <Findings
          repo={route.repo}
          pr={route.pr}
          login={me.login}
          multiTenant={me.multiTenant === true}
          reply={reply}
          {...(runs === undefined ? {} : { runs })}
        />
      );
    }
    case "runs":
      return <Runs repo={route.repo} pr={route.pr} {...await loadRuns(route.repo, route.pr)} />;
    case "learnings":
      return <Learnings status={route.status} {...await loadLearnings(route.status)} />;
    case "usage":
      return <Usage {...await loadUsage()} multiTenant={me.multiTenant === true} />;
    case "acceptance":
      return <Acceptance {...await loadAcceptance()} multiTenant={me.multiTenant === true} />;
    case "bootstrap":
      return <BootstrapPage data={await loadBootstrap()} />;
    case "contributors": {
      const loaded = await loadContributors();
      onTeam(loaded.data.available ? needAttention(loaded.data, loaded.waiting).size : undefined);
      return <ContributorsPage view={route.view} {...loaded} />;
    }
    case "settings":
      return (
        <SettingsPage
          {...await loadSettings({
            byo: me.multiTenant === true && owner,
            org: me.multiTenant === true && owner,
            ...(owner ? { verifyOwnerOrgs: me.ownerOrgs } : {}),
          })}
          owner={owner}
          login={me.login}
          onByoAlerts={onByoAlerts}
        />
      );
    case "extension": {
      const extension = extensions.find(
        (candidate) => candidate.id === route.extensionId && candidate.matchesRoute(route.path),
      );
      if (extension !== undefined) {
        return await extension.loadPage(route.path, me, route.search);
      }
      return <Repos {...await loadRepos()} />;
    }
    case "repos":
      if (route.repo === undefined) return <Repos {...await loadRepos()} />;
      return <Repository repo={route.repo} {...await loadRepository(route.repo)} />;
  }
}

/**
 * Shows a page that throws while it renders as its error, in place of the page. Without it React
 * removes the whole root, navigation and account included. The router keys it by load, so a new
 * page starts without the last one's error.
 */
class PageBoundary extends Component<
  { title: string | undefined; onRetry: () => void; children: ReactNode },
  { error?: unknown }
> {
  override state: { error?: unknown } = {};

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  override render(): ReactNode {
    return "error" in this.state ? (
      <PageError
        title={this.props.title}
        message={errorText(this.state.error)}
        onRetry={this.props.onRetry}
      />
    ) : (
      this.props.children
    );
  }
}

/** What `<main>` shows: a page from one load, and a message about a change made on it. */
interface Shown {
  load: number;
  /** The load's page, or how it failed; none while it's loading. */
  page?: { content: ReactNode } | { error: unknown };
  notice?: string;
  /** The page it's for, for the menu, the breadcrumbs and the tabs; none before the first. */
  route?: Route;
  /** Where to scroll to once it's shown; left where it is when undefined. */
  scroll?: number | undefined;
  /** How many times a section of this Settings page has been gone to. */
  sectionAsked?: number;
}

/** A notice above the page, which stays where it's scrolled. */
const withNotice = (now: Shown, notice: string): Shown => ({ ...now, notice, scroll: undefined });

const EMPTY_EXTENSIONS: readonly DashboardExtension[] = [];

function ByoErrorBanner({
  alerts,
  owner,
}: {
  alerts: readonly ByoAlert[];
  owner: boolean;
}): ReactNode {
  if (alerts.length === 0) return undefined;
  return (
    <div className="callout callout--danger byo-banner" role="alert">
      <strong>Model credential alert</strong>
      <ul className="byo-banner__list">
        {alerts.map((alert) => (
          <li key={alert.credentialId}>
            <span>
              <strong>{byoKindLabel(alert.kind)}</strong>{" "}
              {alert.paused
                ? "paused reviews (pool fallback is off):"
                : "failed and is falling back to the Cloud pool:"}{" "}
              {alert.reason}
            </span>
          </li>
        ))}
      </ul>
      {owner ? (
        <RouteLink route={{ page: "settings", section: "models" }}>
          Review model keys in Settings
        </RouteLink>
      ) : (
        <span className="muted">
          Ask an organization owner to update the model key in Settings.
        </span>
      )}
    </div>
  );
}

/** The link text of an extension's page, which its route doesn't say. */
function extensionName(groups: readonly NavGroup[], route: Route | undefined): string | undefined {
  if (route?.page !== "extension") return undefined;
  return groups.flatMap((group) => group.items).find((item) => item.current)?.label;
}

/**
 * The router: loads the page the URL names, on start, on every History popstate/pushState
 * navigation and when a page asks (`reload`). Another page's outline shows at once, and the page
 * once it's loaded; a page loading itself again stays until then. A load that another has since
 * overtaken is dropped. The menu, the account, the organization and the sidebar's buttons go in
 * index.html's own elements; without one for the organization, it goes with the account.
 */
export function App({
  nav,
  account,
  organization = account,
  search,
  tools,
  extensions = EMPTY_EXTENSIONS,
}: {
  nav: Element;
  account: Element;
  organization?: Element | undefined;
  search?: Element | undefined;
  tools?: Element | undefined;
  extensions?: readonly DashboardExtension[];
}): ReactNode {
  const [me, setMe] = useState<Me>();
  const [switchingTenant, setSwitchingTenant] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [goToOpen, setGoToOpen] = useState(false);
  const [collapsed, toggleCollapsed] = useCollapsed();
  const [shown, setShown] = useState<Shown>({ load: 0 });
  const extensionsRef = useRef(extensions);
  extensionsRef.current = extensions;
  const renders = useRef(0);
  const signedIn = useRef(false);
  /** The load that showed Settings, if one has. */
  const settingsLoad = useRef<number>(undefined);
  /** The address last asked for, and how far down each one left was scrolled. */
  const address = useRef<string>(undefined);
  const scrolls = useRef(new Map<string, number>());

  /** How many of an owner's team need to store credentials, for its tab; none without a team. */
  const [team, setTeam] = useState<number | undefined>(0);

  const onByoAlerts = useCallback((alerts: ByoAlert[]) => {
    setMe((now) => (now === undefined ? undefined : { ...now, byoAlerts: alerts }));
  }, []);

  /** Shows the sign-in page, and forgets who was signed in. */
  const showSignIn = useCallback((load: number, error: string | undefined, from: string) => {
    signedIn.current = false;
    setMe(undefined);
    setTeam(0);
    setShown({
      load,
      route: { page: "signed-out", error },
      page: { content: <SignIn error={error} nextHref={signInHref(from)} /> },
    });
  }, []);

  /**
   * Loads the page the address names. `back` returns to where it was scrolled; `anew` shows the
   * page's outline even on the address already shown; `reload` loads it even if it's the Settings
   * page that's shown, which going to one of its sections doesn't.
   */
  const render = useCallback(
    async ({ back = false, anew = false, reload: again = false } = {}): Promise<void> => {
      const activeExtensions = extensionsRef.current;
      const legacyPath = legacyHashToPath(window.location.hash || "");
      if (legacyPath !== undefined && typeof window.history?.replaceState === "function") {
        window.history.replaceState(null, "", legacyPath);
      }
      const activeLocation = legacyPath ?? readLocation();
      let route = parseRoute(activeLocation, activeExtensions);
      const moved = address.current !== activeLocation;
      if (moved && address.current !== undefined) {
        scrolls.current.set(address.current, window.scrollY);
      }
      address.current = activeLocation;
      setMenuOpen(false);
      setGoToOpen(false);
      const scroll = moved && back ? scrolls.current.get(activeLocation) : undefined;
      // A section of the Settings page shown: nothing to load, and what's typed is kept.
      if (
        !anew &&
        !again &&
        route.page === "settings" &&
        settingsLoad.current === renders.current
      ) {
        setShown((now) => ({
          ...now,
          route,
          scroll: back ? scroll : 0,
          sectionAsked: (now.sectionAsked ?? 0) + 1,
        }));
        return;
      }
      renders.current += 1;
      const load = renders.current;
      const current = () => renders.current === load;
      if (route.page === "signed-out") {
        showSignIn(load, route.error, activeLocation);
        return;
      }
      const outline = () => {
        if (moved || anew) setShown({ load, route, scroll: 0 });
      };
      // Before the first answer there's no one to show a menu for, so no page's outline either.
      if (signedIn.current) outline();
      try {
        const user = await api<Me>("/api/me");
        if (!current()) return;
        if (!signedIn.current) {
          signedIn.current = true;
          outline();
        }
        setMe(user);
        // Anyone else sees their own credentials at the team's address.
        if (route.page === "contributors" && !isActiveOwner(user)) route = { page: "contributors" };
        const content = await loadPage(route, user, activeExtensions, onByoAlerts, (count) => {
          if (!current()) return;
          setTeam(count);
          // Not set up, so there's no team to name the page after.
          if (count === undefined) route = { page: "contributors" };
        });
        if (!current()) return;
        if (route.page === "settings") settingsLoad.current = load;
        setShown({ load, page: { content }, route, scroll });
      } catch (error) {
        if (!current()) return;
        if (error instanceof SignedOut) {
          // As it is now: a filter may have changed it while this loaded.
          showSignIn(load, undefined, readLocation());
        } else setShown({ load, page: { error }, route });
      }
    },
    [onByoAlerts, showSignIn],
  );

  const reload = useCallback((): Promise<void> => render({ reload: true }), [render]);
  const retry = useCallback(() => void render({ anew: true }), [render]);

  const navigate = useCallback(
    (to: string): void => {
      const target = new URL(to, window.location.origin);
      if (target.origin !== window.location.origin) return;
      const next = `${target.pathname}${target.search}${target.hash}`;
      const current = `${readLocation()}${window.location.hash || ""}`;
      if (next !== current) {
        window.history.pushState(null, "", next);
      }
      void render();
    },
    [render],
  );

  const switchTenant = useCallback(
    async (tenantId: string): Promise<void> => {
      setSwitchingTenant(true);
      try {
        const res = await post("/api/tenant", { tenantId });
        if (res.status >= 400) {
          const message =
            typeof res.body.error === "string"
              ? res.body.error
              : `Could not switch organization (${res.status}).`;
          setMenuOpen(false);
          setShown((now) => withNotice(now, message));
          return;
        }
        // The last organization's page goes at once.
        scrolls.current.clear();
        setTeam(0);
        // Its repository and pull request aren't the next one's; the other filters are.
        const here = new URL(window.location.href);
        if (here.searchParams.has("repo") || here.searchParams.has("pr")) {
          here.searchParams.delete("repo");
          here.searchParams.delete("pr");
          window.history.replaceState(null, "", here);
        }
        await render({ anew: true });
      } catch (error) {
        if (error instanceof SignedOut) {
          renders.current += 1;
          showSignIn(renders.current, undefined, readLocation());
          return;
        }
        setMenuOpen(false);
        setShown((now) => withNotice(now, errorText(error)));
      } finally {
        setSwitchingTenant(false);
      }
    },
    [render, showSignIn],
  );

  useEffect(() => {
    const onPopState = () => void render({ back: true });
    const onHashChange = () => {
      if (legacyHashToPath(window.location.hash || "") !== undefined) {
        void render();
      }
    };
    // index.html's own links: the logo, and the one that skips the menu.
    const lockup = document.querySelector<HTMLAnchorElement>(".sidebar .lockup");
    const skip = document.querySelector<HTMLAnchorElement>(".skip-link");
    const onLockupClick = (event: MouseEvent) => {
      if (!isPlainClick(event)) return;
      event.preventDefault();
      navigate("/");
    };
    const onSkipClick = (event: MouseEvent) => {
      event.preventDefault();
      document.getElementById("main")?.focus();
    };
    // A page loads after the browser would scroll back to where it was, so the router does that.
    window.history.scrollRestoration = "manual";
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    lockup?.addEventListener("click", onLockupClick);
    skip?.addEventListener("click", onSkipClick);
    void render();
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
      lockup?.removeEventListener("click", onLockupClick);
      skip?.removeEventListener("click", onSkipClick);
    };
  }, [navigate, render]);

  const { route, page, sectionAsked } = shown;
  const section = route?.page === "settings" ? route.section : undefined;
  const controls = useMemo<PageControls>(
    () => ({
      navigate,
      replace: (to) => {
        window.history.replaceState(null, "", to);
        address.current = readLocation();
      },
      reload,
      renders: () => renders.current,
      notify: (message) =>
        setShown((now) =>
          now.load === renders.current && now.page !== undefined ? withNotice(now, message) : now,
        ),
      section,
      sectionAsked,
    }),
    [navigate, reload, section, sectionAsked],
  );

  const signedOut = route?.page === "signed-out";
  const groups = me === undefined ? [] : navGroups(me, extensions, route);
  const name = extensionName(groups, route);
  const title = signedOut ? "Sign in" : route && (routeTitle(route) ?? name);

  // Before a page's own effects: a section of Settings adds its name.
  useLayoutEffect(() => {
    document.title = title === undefined ? "LGTMoose" : `${title} · LGTMoose`;
  }, [title]);

  useLayoutEffect(() => {
    if (shown.scroll !== undefined && shown.scroll !== window.scrollY) {
      window.scrollTo(0, shown.scroll);
    }
  }, [shown]);

  // The link or button that asked for this page may have gone with the last one: start from the
  // page, not from the top of the document. In the same step that shows the page.
  useLayoutEffect(() => {
    if (shown.load > 1 && page !== undefined && document.activeElement === document.body) {
      document.getElementById("main")?.focus({ preventScroll: true });
    }
  }, [shown.load, page]);

  const organizationMenu =
    me === undefined ? undefined : (
      <OrgSwitcher
        me={me}
        switching={switchingTenant}
        onSwitch={(tenantId) => void switchTenant(tenantId)}
      />
    );
  const accountMenu = me === undefined ? undefined : <AccountMenu me={me} />;

  let content: ReactNode;
  let said: string | undefined;
  if (page === undefined) {
    content =
      route === undefined ? (
        <p className="muted">Loading…</p>
      ) : (
        <PageSkeleton route={route} name={name} />
      );
    if (route !== undefined) said = "Loading…";
  } else if ("error" in page) {
    content = <PageError title={title} message={errorText(page.error)} onRetry={retry} />;
  } else {
    content = page.content;
    if (!signedOut) said = title;
  }

  return (
    <PageProvider value={controls}>
      {createPortal(<NavLinks groups={groups} collapsed={collapsed} />, nav)}
      {createPortal(organizationMenu, organization)}
      {createPortal(accountMenu, account)}
      {me === undefined ? undefined : (
        <>
          {search === undefined
            ? undefined
            : createPortal(<GoToButton onOpen={() => setGoToOpen(true)} />, search)}
          <GoTo
            key={me.activeTenantId ?? ""}
            menu={groups}
            sections={settingsPlaces(me)}
            parts={contributorPlaces(me, team !== undefined)}
            route={route}
            open={goToOpen}
            onOpenChange={setGoToOpen}
          />
        </>
      )}
      {tools === undefined
        ? undefined
        : createPortal(
            <>
              {signedOut ? <ThemeToggle /> : undefined}
              {me === undefined ? undefined : (
                <>
                  <CollapseButton collapsed={collapsed} onToggle={toggleCollapsed} />
                  <Drawer open={menuOpen} onOpenChange={setMenuOpen}>
                    {organizationMenu}
                    <nav className="nav" aria-label="Pages">
                      <NavLinks groups={groups} />
                    </nav>
                    <div className="account">{accountMenu}</div>
                  </Drawer>
                  <GoToButton compact onOpen={() => setGoToOpen(true)} />
                </>
              )}
            </>,
            tools,
          )}
      {/* What a screen reader hears as the page changes: always there, so it's announced. */}
      <p className="sr-only" role="status">
        {said}
      </p>
      {route === undefined || me === undefined ? undefined : (
        <>
          <Breadcrumbs route={route} />
          <PageTabs route={route} team={isActiveOwner(me) ? team : undefined} />
        </>
      )}
      {shown.notice === undefined ? undefined : <p role="status">{shown.notice}</p>}
      {me === undefined || signedOut || (me.byoAlerts?.length ?? 0) === 0 ? undefined : (
        <ByoErrorBanner alerts={me.byoAlerts ?? []} owner={isActiveOwner(me)} />
      )}
      {/* A new page for each load: nothing typed or held on the last one, nor its error, carries over. */}
      <PageBoundary key={shown.load} title={title} onRetry={retry}>
        {content}
      </PageBoundary>
    </PageProvider>
  );
}
