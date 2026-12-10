import { createRoot } from "react-dom/client";
import { App } from "./router.js";
import { ThemeToggle, applyStoredTheme } from "./ui/theme.js";

/** Starts the dashboard in index.html's header and `<main>`. */
const element = (id: string) => document.getElementById(id) as HTMLElement;

applyStoredTheme();
createRoot(element("theme")).render(<ThemeToggle />);
createRoot(element("main")).render(<App nav={element("nav")} account={element("account")} />);
