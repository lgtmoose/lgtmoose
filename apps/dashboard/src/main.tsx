import { createRoot } from "react-dom/client";
import { App } from "./router.js";
import { applyStoredSidebar } from "./shell/sidebar.js";
import { applyStoredTheme } from "./ui/theme.js";

/**
 * Starts the dashboard in index.html's header and `<main>`. A browser can still hold the last
 * release's index.html or app.js and get the other one new, so each must start with the other:
 * elements added since are optional, and the sidebar's tools keep the id `theme`.
 */
const element = (id: string) => document.getElementById(id) as HTMLElement;
const optional = (id: string) => document.getElementById(id) ?? undefined;

applyStoredTheme();
applyStoredSidebar();
createRoot(element("main")).render(
  <App
    nav={element("nav")}
    account={element("account")}
    organization={optional("organization")}
    search={optional("search")}
    tools={optional("theme")}
  />,
);
