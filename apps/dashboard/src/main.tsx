import { createRoot } from "react-dom/client";
import { App } from "./router.js";
import { applyStoredSidebar } from "./shell/sidebar.js";
import { applyStoredTheme } from "./ui/theme.js";

/** Starts the dashboard in index.html's header and `<main>`. */
const element = (id: string) => document.getElementById(id) as HTMLElement;

applyStoredTheme();
applyStoredSidebar();
createRoot(element("main")).render(
  <App
    nav={element("nav")}
    account={element("account")}
    organization={element("organization")}
    tools={element("tools")}
  />,
);
