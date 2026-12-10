import { useState, type ReactNode } from "react";
import { ApiError, SignedOut, api, errorText, send } from "../api.js";
import { Table } from "../components.js";
import {
  isTextSetting,
  listDraft,
  listValue,
  settingGroup,
  settingSource,
  settingValue,
} from "../format.js";
import { usePage } from "../page.js";
import type { Setting } from "../types.js";

/**
 * Runtime settings (NIC-1408): the deploy file's values with owners' overrides on top. Everyone
 * signed in can read them (`GET /api/settings`); an owner of an allowed org can change one
 * (`PUT /api/settings/{key}`) or reset it to the file's value (`DELETE`). The API checks the
 * owner rule and the value; the page only hides the controls from people who aren't owners.
 */

export interface SettingsData {
  settings: Setting[];
  /**
   * Why the API couldn't list them (its `error`), and the stored overrides' keys when one is
   * invalid (its 409's `stored`; NIC-1452).
   */
  failed?: { error: string; stored: string[] };
}

export async function loadSettings(): Promise<SettingsData> {
  try {
    return await api<SettingsData>("/api/settings");
  } catch (error) {
    if (!(error instanceof ApiError) || typeof error.body.error !== "string") throw error;
    const stored = Array.isArray(error.body.stored) ? error.body.stored : [];
    return {
      settings: [],
      failed: {
        error: error.body.error,
        stored: stored.filter((key): key is string => typeof key === "string"),
      },
    };
  }
}

/** The API's refusal of a change: its `error`, or its status. */
function refusal(status: number, body: Record<string, unknown>): string {
  return typeof body.error === "string" ? body.error : `The dashboard API answered ${status}.`;
}

/** The settings in groups by key prefix, in the API's order. */
function groups(settings: readonly Setting[]): [string, Setting[]][] {
  const byGroup = new Map<string, Setting[]>();
  for (const setting of settings) {
    const group = settingGroup(setting.key);
    byGroup.set(group, [...(byGroup.get(group) ?? []), setting]);
  }
  return [...byGroup];
}

/** The field's text for a value: empty when it isn't set, a list comma-separated. */
function draftOf(value: unknown): string {
  if (value === null || value === undefined) return "";
  return Array.isArray(value) ? listDraft(value) : settingValue(value);
}

/** Whether a setting is on or off: its value, or its default, is a boolean. */
function isSwitch(setting: Setting): boolean {
  return typeof (setting.value ?? setting.default) === "boolean";
}

/** Whether a setting is a list, such as `commandAliases`: its value, or its default, is one. */
function isList(setting: Setting): boolean {
  return Array.isArray(setting.value ?? setting.default);
}

/**
 * One setting's field, Save and, for an override, Reset to file: a checkbox for a setting that
 * is on or off, a text field for a provider's model or effort, an `access` choice or a
 * comma-separated list, a number field for the rest (USD, prices, counts, seconds and thinking
 * caps). While a request is out, its controls are disabled;
 * the API's refusal shows under them.
 */
function SettingEditor({
  setting,
  login,
  changed,
}: {
  setting: Setting;
  login: string;
  changed: (setting: Setting) => void;
}): ReactNode {
  const { reload } = usePage();
  const [draft, setDraft] = useState(draftOf(setting.value));
  const [checked, setChecked] = useState(setting.value === true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const path = `/api/settings/${encodeURIComponent(setting.key)}`;

  const request = async (method: "PUT" | "DELETE", value?: unknown): Promise<void> => {
    setBusy(true);
    setMessage("");
    try {
      const { status, body } = await send(method, path, method === "PUT" ? { value } : undefined);
      if (status !== 200) {
        setMessage(refusal(status, body));
        return;
      }
      const source = body.source === "database" ? "database" : "file";
      const updated: Setting = {
        key: setting.key,
        value: body.value ?? null,
        source,
        default: setting.default,
        description: setting.description,
        // The API's answer doesn't say who or when: it was this person, now.
        ...(source === "database" ? { updatedBy: login, updatedAt: new Date().toISOString() } : {}),
      };
      setDraft(draftOf(updated.value));
      setChecked(updated.value === true);
      changed(updated);
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const list = isList(setting);
  const text = list || isTextSetting(setting.key);
  const save = (): void => {
    if (isSwitch(setting)) {
      void request("PUT", checked);
      return;
    }
    // An empty list is a value: none.
    if (list) {
      void request("PUT", listValue(draft));
      return;
    }
    if (text) {
      if (draft.trim() === "") {
        setMessage("Enter a value, or reset to the deploy file's.");
        return;
      }
      void request("PUT", draft.trim());
      return;
    }
    const number = Number(draft);
    if (draft.trim() === "" || !Number.isFinite(number)) {
      setMessage("Enter a number.");
      return;
    }
    void request("PUT", number);
  };

  const label = `New value for ${setting.key}`;
  return (
    <form
      className="setting-form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      {isSwitch(setting) ? (
        <input
          type="checkbox"
          aria-label={label}
          checked={checked}
          disabled={busy}
          onChange={(event) => setChecked(event.target.checked)}
        />
      ) : (
        <input
          type={text ? "text" : "number"}
          {...(text ? {} : { step: "any" })}
          aria-label={label}
          value={draft}
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
        />
      )}{" "}
      <button type="submit" disabled={busy}>
        Save
      </button>
      {setting.source === "database" ? (
        <>
          {" "}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(`Reset ${setting.key} to the deploy file's value?`)) return;
              void request("DELETE");
            }}
          >
            Reset to file
          </button>
        </>
      ) : undefined}
      {message === "" ? undefined : (
        <pre className="body" role="alert">
          {message}
        </pre>
      )}
    </form>
  );
}

/**
 * Reset to file for a stored override while the settings can't be listed: it removes the
 * override after a confirm (`DELETE`, which the API doesn't check against the other
 * overrides), then loads the page again.
 */
function ResetStored({ settingKey }: { settingKey: string }): ReactNode {
  const { reload } = usePage();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const reset = async (): Promise<void> => {
    if (!window.confirm(`Reset ${settingKey} to the deploy file's value?`)) return;
    setBusy(true);
    setMessage("");
    try {
      const path = `/api/settings/${encodeURIComponent(settingKey)}`;
      const { status, body } = await send("DELETE", path);
      if (status !== 200) {
        setMessage(refusal(status, body));
        return;
      }
      await reload();
    } catch (error) {
      if (error instanceof SignedOut) {
        await reload();
        return;
      }
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" disabled={busy} onClick={() => void reset()}>
        Reset to file
      </button>
      {message === "" ? undefined : (
        <pre className="body" role="alert">
          {message}
        </pre>
      )}
    </>
  );
}

/**
 * Every runtime setting by group; owners get a field per setting to change it. When the API
 * can't list them, its message instead, with each stored override and, for an owner, its Reset.
 */
export function SettingsPage({
  settings: initial,
  failed,
  owner,
  login,
}: SettingsData & { owner: boolean; login: string }): ReactNode {
  const [settings, setSettings] = useState(initial);
  const changed = (updated: Setting): void =>
    setSettings((now) => now.map((each) => (each.key === updated.key ? updated : each)));
  if (failed !== undefined) {
    return (
      <>
        <h1>Settings</h1>
        <pre className="body" role="alert">
          {failed.error}
        </pre>
        {owner ? undefined : <p role="note">Only org owners can change settings.</p>}
        {failed.stored.length === 0 ? undefined : (
          <Table
            headings={["Stored override", ...(owner ? ["Change"] : [])]}
            rows={failed.stored.map((key) => [
              <code>{key}</code>,
              ...(owner ? [<ResetStored settingKey={key} />] : []),
            ])}
          />
        )}
      </>
    );
  }
  return (
    <>
      <h1>Settings</h1>
      <p className="muted">
        Runtime settings: the deploy file's values, with any overrides on top. A change applies to
        work that starts after it. "Reset to file" removes the override, so the deploy file's
        applies again.
      </p>
      {owner ? undefined : <p role="note">Only org owners can change settings.</p>}
      {groups(settings).map(([group, rows]) => (
        <section key={group}>
          <h2>{group}</h2>
          <Table
            headings={[
              "Setting",
              "Description",
              "Value",
              "Source",
              "Default",
              ...(owner ? ["Change"] : []),
            ]}
            rows={rows.map((setting) => [
              <code>{setting.key}</code>,
              setting.description,
              settingValue(setting.value),
              settingSource(setting),
              settingValue(setting.default),
              ...(owner
                ? [<SettingEditor setting={setting} login={login} changed={changed} />]
                : []),
            ])}
          />
        </section>
      ))}
    </>
  );
}
