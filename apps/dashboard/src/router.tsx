import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { SignedOut, api, errorText, post } from "./api.js";
import { A, RouteLink } from "./components.js";
import {
  normalizeExtensionPathname,
  visibleExtensionNavItems,
  type DashboardExtension,
  type DashboardExtensionRoute,
  type DashboardNavItem,
} from "./extensions.js";
import { legacyHashToPath, parseRoute, safeRootPath, signInHref, type Route } from "./format.js";
import { PageProvider, type PageControls } from "./page.js";
import type { ByoAlert, Me } from "./types.js";
import { Button } from "./ui/kit.js";
import { Acceptance, loadAcceptance } from "./views/acceptance.js";
import { BootstrapPage, loadBootstrap } from "./views/bootstrap.js";
import { byoKindLabel } from "./views/byo-keys.js";
import { ContributorsPage, loadContributors } from "./views/contributors.js";
import { Findings, loadFindings } from "./views/findings.js";
import { Learnings, loadLearnings } from "./views/learnings.js";
import { loadOverview, Overview } from "./views/overview.js";
import { loadRepos, Repos } from "./views/repos.js";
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

function isActiveOwner(me: Me): boolean {
  return me.activeRole === undefined ? me.ownerOrgs.length > 0 : me.activeRole === "owner";
}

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
): Promise<ReactNode> {
  const owner = isActiveOwner(me);
  switch (route.page) {
    // Not awaited: each card shows its own load as it settles.
    case "overview":
      return <Overview loads={loadOverview()} owner={owner} />;
    case "welcome":
      return <WelcomePage state={await loadWelcome()} />;
    case "findings":
      return (
        <Findings
          repo={route.repo}
          pr={route.pr}
          login={me.login}
          multiTenant={me.multiTenant === true}
          reply={await loadFindings(route.repo, route.pr)}
        />
      );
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
    case "contributors":
      return <ContributorsPage {...await loadContributors()} />;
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
      return <Repos {...await loadRepos()} />;
  }
}

function extensionNavHref(rawHref: string, fallbackPathname: string): string {
  return (
    legacyHashToPath(rawHref) ?? safeRootPath(rawHref) ?? safeRootPath(fallbackPathname) ?? "/"
  );
}

/**
 * The navigation, the Overview first; Settings only for an owner of an allowed org, who can
 * change them.
 */
function Nav({
  me,
  page,
  activePathname,
  extensions,
  navigate,
}: {
  me: Me;
  page: Route["page"] | undefined;
  activePathname?: string | undefined;
  extensions: readonly DashboardExtension[];
  navigate: (to: string) => void;
}): ReactNode {
  const link = (route: Route, text: string) => (
    <RouteLink route={route} current={route.page === page}>
      {text}
    </RouteLink>
  );
  const extLinks = visibleExtensionNavItems(extensions, me);
  return (
    <>
      {link({ page: "overview" }, "Overview")}
      {me.multiTenant === true ? link({ page: "welcome" }, "Welcome") : undefined}
      {link({ page: "repos" }, "Repositories")}
      {link({ page: "findings", repo: undefined }, "Open findings")}
      {link({ page: "runs", repo: undefined }, "Review runs")}
      {link({ page: "learnings", status: "pending" }, "Learnings")}
      {link({ page: "bootstrap" }, "Learn from history")}
      {link({ page: "usage" }, "Usage")}
      {link({ page: "acceptance" }, "Acceptance")}
      {link({ page: "contributors" }, "Contributors")}
      {extLinks.map(({ extensionId, item, pathname }) => {
        const href = extensionNavHref(item.href, pathname);
        return (
          <A
            key={`${extensionId}:${item.id}`}
            href={href}
            current={page === "extension" && activePathname === pathname}
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.defaultPrevented ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return;
              }
              event.preventDefault();
              navigate(href);
            }}
          >
            {item.label}
          </A>
        );
      })}
      {isActiveOwner(me) ? link({ page: "settings" }, "Settings") : undefined}
    </>
  );
}

function Account({
  me,
  switching,
  onSwitchTenant,
}: {
  me: Me;
  switching: boolean;
  onSwitchTenant: (tenantId: string) => void;
}): ReactNode {
  const tenants = me.tenants ?? [];
  const activeTenantId = me.activeTenantId ?? tenants[0]?.tenantId ?? "";
  return (
    <>
      {tenants.length > 1 ? (
        <div className="account__org-wrap">
          <label className="account__org-label" htmlFor="tenant-switcher">
            Organization
          </label>
          <select
            id="tenant-switcher"
            className="account__org-select"
            value={activeTenantId}
            disabled={switching}
            onChange={(event) => onSwitchTenant(event.target.value)}
          >
            {tenants.map((tenant) => (
              <option key={tenant.tenantId} value={tenant.tenantId}>
                {tenant.login}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {tenants.length === 1 && tenants[0] !== undefined ? (
        <span className="account__org">{tenants[0].login}</span>
      ) : null}
      <div className="account__user">
        <span className="account__login" data-initial={me.login.charAt(0).toUpperCase()}>
          {`${me.login} `}
        </span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void fetch("/api/auth/logout", {
              method: "POST",
              credentials: "same-origin",
              headers: { "content-type": "application/json" },
              body: "{}",
            }).finally(() => {
              window.history.replaceState(null, "", "/signed-out");
              window.location.reload();
            });
          }}
        >
          Sign out
        </Button>
      </div>
    </>
  );
}

/**
 * Shows a page that throws while it renders as its error, in place of the page. Without it React
 * removes the whole root, navigation and account included. The router keys it by load, so a new
 * page starts without the last one's error.
 */
class PageBoundary extends Component<{ children: ReactNode }, { error?: unknown }> {
  override state: { error?: unknown } = {};

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  override render(): ReactNode {
    return "error" in this.state ? (
      <p role="alert">{errorText(this.state.error)}</p>
    ) : (
      this.props.children
    );
  }
}

/** What `<main>` shows: a page from one load, and a message about a change made on it. */
interface Shown {
  load: number;
  page: ReactNode;
  notice?: string;
  /** The route it's for, for the navigation's current link. */
  route?: Route["page"];
  /** Normalized pathname for highlighting matching extension nav items. */
  pathname?: string;
}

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
        <RouteLink route={{ page: "settings" }}>Review model keys in Settings</RouteLink>
      ) : (
        <span className="muted">
          Ask an organization owner to update the model key in Settings.
        </span>
      )}
    </div>
  );
}

/**
 * The router: loads the page the URL names, on start, on every History popstate/pushState
 * navigation and when a page asks (`reload`), and shows it in place of the last once it's loaded.
 * A load that another has since overtaken is dropped. The navigation and account go in the header's
 * own elements.
 */
export function App({
  nav,
  account,
  extensions = EMPTY_EXTENSIONS,
}: {
  nav: Element;
  account: Element;
  extensions?: readonly DashboardExtension[];
}): ReactNode {
  const [me, setMe] = useState<Me>();
  const [switchingTenant, setSwitchingTenant] = useState(false);
  const [shown, setShown] = useState<Shown>({
    load: 0,
    page: <p className="muted">Loading…</p>,
  });
  const extensionsRef = useRef(extensions);
  extensionsRef.current = extensions;
  const renders = useRef(0);

  const onByoAlerts = useCallback((alerts: ByoAlert[]) => {
    setMe((now) => (now === undefined ? undefined : { ...now, byoAlerts: alerts }));
  }, []);

  const render = useCallback(async (): Promise<void> => {
    const activeExtensions = extensionsRef.current;
    renders.current += 1;
    const load = renders.current;
    const current = () => renders.current === load;
    const legacyPath = legacyHashToPath(window.location.hash || "");
    if (legacyPath !== undefined && typeof window.history?.replaceState === "function") {
      window.history.replaceState(null, "", legacyPath);
    }
    const activeLocation = legacyPath ?? readLocation();
    const route = parseRoute(activeLocation, activeExtensions);
    const loginHref = signInHref(activeLocation);
    if (route.page === "signed-out") {
      setMe(undefined);
      setShown({ load, page: <SignIn error={route.error} nextHref={loginHref} /> });
      return;
    }
    const routePath =
      route.page === "extension" ? route.path : normalizeExtensionPathname(activeLocation);
    try {
      const signedIn = await api<Me>("/api/me");
      if (!current()) return;
      setMe(signedIn);
      const page = await loadPage(route, signedIn, activeExtensions, onByoAlerts);
      if (current()) setShown({ load, page, route: route.page, pathname: routePath });
    } catch (error) {
      if (!current()) return;
      if (error instanceof SignedOut) {
        setMe(undefined);
        setShown({ load, page: <SignIn error={undefined} nextHref={loginHref} /> });
        return;
      }
      setShown({
        load,
        page: <p role="alert">{errorText(error)}</p>,
        route: route.page,
        pathname: routePath,
      });
    }
  }, [onByoAlerts]);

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
          setShown((now) => ({ ...now, notice: message }));
          return;
        }
        await render();
      } catch (error) {
        if (error instanceof SignedOut) {
          setMe(undefined);
          const loginHref = signInHref(readLocation());
          setShown((now) => ({
            ...now,
            page: <SignIn error={undefined} nextHref={loginHref} />,
          }));
          return;
        }
        setShown((now) => ({ ...now, notice: errorText(error) }));
      } finally {
        setSwitchingTenant(false);
      }
    },
    [render],
  );

  useEffect(() => {
    const onPopState = () => void render();
    const onHashChange = () => {
      if (legacyHashToPath(window.location.hash || "") !== undefined) {
        void render();
      }
    };
    const lockup = document.querySelector<HTMLAnchorElement>(".sidebar .lockup");
    const onLockupClick = (event: MouseEvent) => {
      if (
        event.button !== 0 ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      event.preventDefault();
      navigate("/");
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    lockup?.addEventListener("click", onLockupClick);
    void render();
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
      lockup?.removeEventListener("click", onLockupClick);
    };
  }, [navigate, render]);

  const controls = useMemo<PageControls>(
    () => ({
      navigate,
      reload: render,
      renders: () => renders.current,
      notify: (message) =>
        setShown((now) => (now.load === renders.current ? { ...now, notice: message } : now)),
    }),
    [navigate, render],
  );

  return (
    <PageProvider value={controls}>
      {createPortal(
        me === undefined ? undefined : (
          <Nav
            me={me}
            page={shown.route}
            activePathname={shown.pathname}
            extensions={extensions}
            navigate={navigate}
          />
        ),
        nav,
      )}
      {createPortal(
        me === undefined ? undefined : (
          <Account
            me={me}
            switching={switchingTenant}
            onSwitchTenant={(tenantId) => {
              void switchTenant(tenantId);
            }}
          />
        ),
        account,
      )}
      {shown.notice === undefined ? undefined : <p role="status">{shown.notice}</p>}
      {me === undefined ||
      shown.route === "signed-out" ||
      (me.byoAlerts?.length ?? 0) === 0 ? undefined : (
        <ByoErrorBanner alerts={me.byoAlerts ?? []} owner={isActiveOwner(me)} />
      )}
      {/* A new page for each load: nothing typed or held on the last one, nor its error, carries over. */}
      <PageBoundary key={shown.load}>{shown.page}</PageBoundary>
    </PageProvider>
  );
}
