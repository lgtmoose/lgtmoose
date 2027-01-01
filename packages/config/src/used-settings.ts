import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { repoConfigRows } from "./reference.js";

/** One `.lgtmoose.yaml` setting, in the words of the configuration reference. */
export interface SettingDescription {
  /** The key's path as the reference writes it, such as `gate.nit_cap` or `checks[].name`. */
  key: string;
  description: string;
}

/**
 * Settings whose description stays out of prompts (NIC-2610): a prompt changes only with an eval
 * run, and these are about when a review or a verify run (NIC-1987) starts, not about the code.
 */
const NOT_IN_PROMPTS: ReadonlySet<string> = new Set([
  "review.full_before_approval",
  "verify.trigger",
]);

/** The reference's descriptions by key, in its order. A key that takes several forms has several. */
let described: Map<string, string[]> | undefined;

function descriptions(): Map<string, string[]> {
  if (described !== undefined) return described;
  described = new Map();
  for (const { key, description } of repoConfigRows()) {
    if (NOT_IN_PROMPTS.has(key)) continue;
    const all = described.get(key) ?? [];
    if (description !== undefined && !all.includes(description)) all.push(description);
    described.set(key, all);
  }
  return described;
}

/**
 * The descriptions of the settings that any of these `.lgtmoose.yaml` texts uses (NIC-2333), in
 * the reference's order. For a prompt's trusted part, so nothing from the texts is returned: a key
 * is only looked up, and an unknown key, a value or a parse error is ignored. It never throws on
 * a text that isn't valid: it finds what it can. The caller limits how long a text may be.
 */
export function describeUsedSettings(texts: readonly string[]): SettingDescription[] {
  const known = descriptions();
  const used = new Set<string>();
  // Only known keys are followed, so the walk is no deeper than the schema. Aliases aren't.
  const visit = (node: unknown, path: string): void => {
    if (isSeq(node)) {
      for (const item of node.items) if (isMap(item)) visit(item, `${path}[]`);
    } else if (isMap(node)) {
      for (const { key, value } of node.items) {
        if (!isScalar(key) || typeof key.value !== "string") continue;
        // A dot or bracket in a key would read as a path.
        if (/[.[\]]/.test(key.value)) continue;
        const at = path === "" ? key.value : `${path}.${key.value}`;
        if (!known.has(at)) continue;
        used.add(at);
        visit(value, at);
      }
    }
  };
  for (const text of texts) {
    try {
      // The duplicate-key check compares every pair of keys, and errors' extracts aren't read.
      visit(parseDocument(text, { uniqueKeys: false, prettyErrors: false }).contents, "");
    } catch {
      // Too much nesting, say: the text adds nothing.
    }
  }
  return [...known].flatMap(([key, all]) =>
    used.has(key) && all.length > 0 ? [{ key, description: all.join(" ") }] : [],
  );
}
