/** What a redacted value is replaced with. */
export const REDACTED = "[REDACTED]";

/**
 * Values this long or longer are redacted wherever they appear, even inside other text. Shorter
 * ones are redacted only as a whole token, so a value such as `on` doesn't blank out "button".
 */
export const MIN_SUBSTRING_LENGTH = 6;

/** Replaces environment values in text and in every string of a JSON value. */
export interface Redactor {
  text(value: string): string;
  /** A copy with every string redacted. Numbers, booleans and keys are left as they are. */
  deep<T>(value: T): T;
}

// A token character. A short value is redacted only where it isn't next to one of these.
const TOKEN = "A-Za-z0-9_";

/**
 * Builds a redactor for these values. Each value is also matched in the forms it takes when an app
 * prints it inside a URL or a JSON string, and a multi-line value (a PEM key) line by line, since
 * that's how it shows up in logs.
 */
export function createRedactor(values: Iterable<string>): Redactor {
  const long = new Set<string>();
  const short = new Set<string>();
  for (const value of values) {
    for (const form of formsOf(value)) {
      if (form.trim() === "") continue;
      (form.length >= MIN_SUBSTRING_LENGTH ? long : short).add(form);
    }
  }
  // Longest first, so a value that contains another is replaced whole.
  const byLength = (a: string, b: string) => b.length - a.length;
  const parts = [
    ...[...long].sort(byLength).map(escapeRegExp),
    ...[...short].sort(byLength).map((v) => `(?<![${TOKEN}])${escapeRegExp(v)}(?![${TOKEN}])`),
  ];
  const pattern = parts.length > 0 ? new RegExp(parts.join("|"), "g") : undefined;

  const text = (value: string) => (pattern ? value.replace(pattern, REDACTED) : value);
  const deep = <T>(value: T): T => {
    if (typeof value === "string") return text(value) as T;
    if (Array.isArray(value)) return value.map((item: unknown) => deep(item)) as T;
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, deep(item as unknown)]),
      ) as T;
    }
    return value;
  };
  return { text, deep };
}

function formsOf(value: string): string[] {
  const forms = [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)];
  if (value.includes("\n")) {
    forms.push(
      ...value.split(/\r?\n/).filter((line) => line.trim().length >= MIN_SUBSTRING_LENGTH),
    );
  }
  return forms;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
