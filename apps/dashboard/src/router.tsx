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
import { SignedOut, api, errorText } from "./api.js";
import { RouteLink } from "./components.js";
import { parseRoute, type Route } from "./format.js";
import { PageProvider, type PageControls } from "./page.js";
import type { Me } from "./types.js";
import { Acceptance, loadAcceptance } from "./views/acceptance.js";
import { BootstrapPage, loadBootstrap } from "./views/bootstrap.js";
import { ContributorsPage, loadContributors } from "./views/contributors.js";
import { Findings, loadFindings } from "./views/findings.js";
import { Learnings, loadLearnings } from "./views/learnings.js";
import { loadRepos, Repos } from "./views/repos.js";
import { loadRuns, Runs } from "./views/runs.js";
import { loadSettings, SettingsPage } from "./views/settings.js";
import { SignIn } from "./views/sign-in.js";
import { loadUsage, Usage } from "./views/usage.js";

/**
 * The dashboard (NIC-840): open findings, review runs, learnings, provider usage and acceptance
 * for the repositories the signed-in person can see. The location hash names the page
 * (`parseRoute`); every call goes to /api on this same origin.
 */

/** Loads a signed-in page's data, then the page built from it. */
async function loadPage(route: Exclude<Route, { page: "signed-out" }>, me: Me): Promise<ReactNode> {
  switch (route.page) {
    case "findings":
      return (
        <Findings
          repo={route.repo}
          pr={route.pr}
          login={me.login}
          reply={await loadFindings(route.repo, route.pr)}
        />
      );
    case "runs":
      return <Runs repo={route.repo} pr={route.pr} {...await loadRuns(route.repo, route.pr)} />;
    case "learnings":
      return <Learnings status={route.status} {...await loadLearnings(route.status)} />;
    case "usage":
      return <Usage {...await loadUsage()} />;
    case "acceptance":
      return <Acceptance {...await loadAcceptance()} />;
    case "bootstrap":
      return <BootstrapPage data={await loadBootstrap()} />;
    case "contributors":
      return <ContributorsPage {...await loadContributors()} />;
    case "settings":
      return (
        <SettingsPage {...await loadSettings()} owner={me.ownerOrgs.length > 0} login={me.login} />
      );
    default:
      return <Repos {...await loadRepos()} />;
  }
}

/** The navigation; Settings only for an owner of an allowed org, who can change them. */
function Nav({ me }: { me: Me }): ReactNode {
  return (
    <>
      <RouteLink route={{ page: "repos" }}>Repositories</RouteLink>
      <RouteLink route={{ page: "findings", repo: undefined }}>Open findings</RouteLink>
      <RouteLink route={{ page: "runs", repo: undefined }}>Review runs</RouteLink>
      <RouteLink route={{ page: "learnings", status: "pending" }}>Learnings</RouteLink>
      <RouteLink route={{ page: "bootstrap" }}>Learn from history</RouteLink>
      <RouteLink route={{ page: "usage" }}>Usage</RouteLink>
      <RouteLink route={{ page: "acceptance" }}>Acceptance</RouteLink>
      <RouteLink route={{ page: "contributors" }}>Contributors</RouteLink>
      {me.ownerOrgs.length > 0 ? (
        <RouteLink route={{ page: "settings" }}>Settings</RouteLink>
      ) : undefined}
    </>
  );
}

function Account({ me }: { me: Me }): ReactNode {
  return (
    <>
      <span className="muted">{`${me.login} `}</span>
      <button
        type="button"
        onClick={() => {
          void fetch("/api/auth/logout", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: "{}",
          }).finally(() => {
            window.location.hash = "#/signed-out";
            window.location.reload();
          });
        }}
      >
        Sign out
      </button>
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
}

/**
 * The router: loads the page the location names, on start, on every hash change and when a page
 * asks (`reload`), and shows it in place of the last once it's loaded. A load that another has
 * since overtaken is dropped. The navigation and account go in the header's own elements.
 */
export function App({ nav, account }: { nav: Element; account: Element }): ReactNode {
  const [me, setMe] = useState<Me>();
  const [shown, setShown] = useState<Shown>({
    load: 0,
    page: <p className="muted">Loading…</p>,
  });
  const renders = useRef(0);

  const render = useCallback(async (): Promise<void> => {
    renders.current += 1;
    const load = renders.current;
    const current = () => renders.current === load;
    const route = parseRoute(window.location.hash);
    if (route.page === "signed-out") {
      setMe(undefined);
      setShown({ load, page: <SignIn error={route.error} /> });
      return;
    }
    try {
      const signedIn = await api<Me>("/api/me");
      if (!current()) return;
      setMe(signedIn);
      const page = await loadPage(route, signedIn);
      if (current()) setShown({ load, page });
    } catch (error) {
      if (!current()) return;
      if (error instanceof SignedOut) {
        setMe(undefined);
        setShown({ load, page: <SignIn error={undefined} /> });
        return;
      }
      setShown({ load, page: <p role="alert">{errorText(error)}</p> });
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => void render();
    window.addEventListener("hashchange", onHashChange);
    void render();
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [render]);

  const controls = useMemo<PageControls>(
    () => ({
      reload: render,
      renders: () => renders.current,
      notify: (message) =>
        setShown((now) => (now.load === renders.current ? { ...now, notice: message } : now)),
    }),
    [render],
  );

  return (
    <PageProvider value={controls}>
      {createPortal(me === undefined ? undefined : <Nav me={me} />, nav)}
      {createPortal(me === undefined ? undefined : <Account me={me} />, account)}
      {shown.notice === undefined ? undefined : <p role="status">{shown.notice}</p>}
      {/* A new page for each load: nothing typed or held on the last one, nor its error, carries over. */}
      <PageBoundary key={shown.load}>{shown.page}</PageBoundary>
    </PageProvider>
  );
}
