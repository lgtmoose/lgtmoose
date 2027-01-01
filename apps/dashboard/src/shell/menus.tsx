import * as RadixMenu from "@radix-ui/react-dropdown-menu";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LocalLink } from "../components.js";
import { routePath } from "../format.js";
import type { Me } from "../types.js";
import { chooseTheme, themeChoice, type ThemeChoice } from "../ui/theme.js";
import { Icon } from "./icons.js";

/** A name's first letter on a coloured tile, for the organization and the account. */
function Initial({ name, round = false }: { name: string; round?: boolean }): ReactNode {
  return (
    <span className={round ? "initial initial--round" : "initial"} aria-hidden="true">
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

/** A choice in a menu, with a check on the one chosen. */
function Choice({
  value,
  keepOpen = false,
  children,
}: {
  value: string;
  /** Leave the menu open when it's chosen. */
  keepOpen?: boolean;
  children: string;
}): ReactNode {
  return (
    <RadixMenu.RadioItem
      value={value}
      className="menu__item"
      onSelect={(event) => {
        if (keepOpen) event.preventDefault();
      }}
    >
      {children}
      <RadixMenu.ItemIndicator className="menu__check">
        <Icon name="check" />
      </RadixMenu.ItemIndicator>
    </RadixMenu.RadioItem>
  );
}

/**
 * The organization shown: a menu to switch it for someone in several, its name for someone in
 * one, and nothing in a deployment without tenants.
 */
export function OrgSwitcher({
  me,
  switching,
  onSwitch,
}: {
  me: Me;
  switching: boolean;
  onSwitch: (tenantId: string) => void;
}): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const wasSwitching = useRef(false);
  // Disabled while it switched, the button couldn't take the focus back as its menu closed. After
  // a switch that worked, the new page has it by now.
  useEffect(() => {
    if (wasSwitching.current && !switching && document.activeElement === document.body) {
      button.current?.focus();
    }
    wasSwitching.current = switching;
  }, [switching]);
  const tenants = me.tenants ?? [];
  const active = tenants.find((tenant) => tenant.tenantId === me.activeTenantId) ?? tenants[0];
  if (active === undefined) return undefined;
  const name = (
    <>
      <Initial name={active.login} />
      <span className="sidebar-menu__name">
        <span className="sr-only">Organization:</span> {active.login}
      </span>
    </>
  );
  if (tenants.length === 1) return <div className="sidebar-menu">{name}</div>;
  return (
    <RadixMenu.Root modal={false}>
      <RadixMenu.Trigger
        ref={button}
        className="sidebar-menu sidebar-menu--button"
        disabled={switching}
      >
        {name}
        <span className="sidebar-menu__more">
          <Icon name="chevrons" />
        </span>
      </RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content className="menu menu--dropdown" align="start" sideOffset={4}>
          <RadixMenu.Label className="menu__label">Switch organization</RadixMenu.Label>
          <RadixMenu.RadioGroup
            value={active.tenantId}
            onValueChange={(tenantId) => {
              if (tenantId !== active.tenantId) onSwitch(tenantId);
            }}
          >
            {tenants.map((tenant) => (
              <Choice key={tenant.tenantId} value={tenant.tenantId}>
                {tenant.login}
              </Choice>
            ))}
          </RadixMenu.RadioGroup>
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}

const THEMES: readonly { value: ThemeChoice; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** The theme's choices. Mounted when the menu opens, so it starts from the choice now. */
function ThemeChoices(): ReactNode {
  const [choice, setChoice] = useState(themeChoice);
  return (
    <RadixMenu.RadioGroup
      value={choice}
      aria-label="Theme"
      onValueChange={(value) => {
        chooseTheme(value as ThemeChoice);
        setChoice(value as ThemeChoice);
      }}
    >
      {THEMES.map(({ value, label }) => (
        <Choice key={value} value={value} keepOpen>
          {label}
        </Choice>
      ))}
    </RadixMenu.RadioGroup>
  );
}

/** Ends the session, then loads the sign-in page, whether or not the API answered. */
function signOut(): void {
  void fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: "{}",
  }).finally(() => {
    window.history.replaceState(null, "", "/signed-out");
    window.location.reload();
  });
}

/** Who is signed in, and a menu with the theme, their own credentials and Sign out. */
export function AccountMenu({ me }: { me: Me }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <RadixMenu.Root modal={false} open={open} onOpenChange={setOpen}>
      <RadixMenu.Trigger className="sidebar-menu sidebar-menu--button">
        <Initial name={me.login} round />
        <span className="sidebar-menu__name">
          <span className="sr-only">Account:</span> {me.login}
        </span>
        <span className="sidebar-menu__more">
          <Icon name="chevrons" />
        </span>
      </RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content className="menu menu--dropdown" side="top" align="start" sideOffset={4}>
          <RadixMenu.Label className="menu__label">Theme</RadixMenu.Label>
          <ThemeChoices />
          <RadixMenu.Separator className="menu__separator" />
          <RadixMenu.Item className="menu__item" asChild>
            <LocalLink href={routePath({ page: "contributors" })} onClick={() => setOpen(false)}>
              Your credentials
            </LocalLink>
          </RadixMenu.Item>
          <RadixMenu.Item className="menu__item" onSelect={signOut}>
            Sign out
          </RadixMenu.Item>
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}
