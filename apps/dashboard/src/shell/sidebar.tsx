import * as RadixDialog from "@radix-ui/react-dialog";
import { useEffect, useState, type ReactNode } from "react";
import { Icon } from "./icons.js";

/**
 * The sidebar collapsed to icons: kept in this browser, and set as `data-sidebar` on <html> for
 * app.css. Storage can be blocked, so each access is guarded, as the theme's is.
 */
const KEY = "lgtmoose.sidebar";

function storedCollapsed(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "collapsed";
  } catch {
    return false;
  }
}

function show(collapsed: boolean): void {
  if (collapsed) document.documentElement.dataset.sidebar = "collapsed";
  else delete document.documentElement.dataset.sidebar;
}

/** Sets the stored width on <html>, before the first render. */
export function applyStoredSidebar(): void {
  show(storedCollapsed());
}

/** Whether the sidebar is collapsed, and a function that switches it and keeps the choice. */
export function useCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(
    () => document.documentElement.dataset.sidebar === "collapsed",
  );
  const toggle = (): void => {
    const next = !collapsed;
    setCollapsed(next);
    show(next);
    try {
      window.localStorage.setItem(KEY, next ? "collapsed" : "open");
    } catch {
      // Not stored: the width holds until the page loads again.
    }
  };
  return [collapsed, toggle];
}

/** Collapses the sidebar to icons, or opens it again; on wide screens only (app.css). */
export function CollapseButton({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}): ReactNode {
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <button
      type="button"
      className="btn btn--ghost btn--icon collapse-button"
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      <Icon name="sidebar" />
    </button>
  );
}

/** Where the sidebar takes the drawer's place: app.css's width for it. */
const WIDE = "(min-width: 861px)";

/**
 * The menu on narrow screens: a button, and the sidebar's contents in a drawer over the page. Focus
 * stays in the drawer while it's open and returns to the button; Escape and a click outside close it.
 */
export function Drawer({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}): ReactNode {
  useEffect(() => {
    if (!open) return undefined;
    const wide = window.matchMedia?.(WIDE);
    const onChange = () => {
      if (wide?.matches === true) onOpenChange(false);
    };
    wide?.addEventListener("change", onChange);
    return () => wide?.removeEventListener("change", onChange);
  }, [open, onOpenChange]);
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Trigger className="btn btn--ghost btn--icon menu-button" aria-label="Open menu">
        <Icon name="menu" />
      </RadixDialog.Trigger>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="drawer-overlay" />
        <RadixDialog.Content className="drawer" aria-describedby={undefined}>
          <div className="drawer__top">
            <RadixDialog.Title className="drawer__title">Menu</RadixDialog.Title>
            <RadixDialog.Close className="btn btn--ghost btn--icon" aria-label="Close menu">
              <Icon name="close" />
            </RadixDialog.Close>
          </div>
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
