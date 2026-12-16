import { VERIFY_VARIABLE_NAME } from "@lgtmoose/config";

/**
 * A `.env` file's variables, for `lgtmoose verify env set --from-file` (NIC-1319). One
 * `NAME=value` per line, with an optional `export ` in front. Blank lines and `#` comments are
 * skipped. A value may be in double quotes (with the `\n`, `\r`, `\t`, `\"` and `\\` escapes; any
 * other backslash is kept) or single quotes (taken as it is); an unquoted value ends at ` #`.
 * Multi-line values aren't read.
 *
 * Errors name the line number and, where it helps, the variable's name: never a value, or any
 * other text from the line, which may be a value.
 */
export class DotEnvError extends Error {
  override name = "DotEnvError";
}

export function parseDotEnv(text: string): Record<string, string> {
  // No prototype: `__proto__`, `constructor` and `prototype` are variables like any other.
  const out = Object.create(null) as Record<string, string>;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    const at = `line ${index + 1}`;
    if (line === "" || line.startsWith("#")) continue;
    // The value keeps its leading whitespace here, so ` # note` reads as a comment, not a value.
    const match = /^(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(line);
    const name = match?.[1];
    if (match === null || name === undefined) {
      throw new DotEnvError(`${at} isn't NAME=value.`);
    }
    if (!VERIFY_VARIABLE_NAME.test(name)) {
      throw new DotEnvError(
        `${at}: a variable's name is letters, digits and underscores, not starting with a digit.`,
      );
    }
    if (Object.hasOwn(out, name)) throw new DotEnvError(`${at}: ${name} is set twice.`);
    out[name] = valueOf(match[2] ?? "", `${at} (${name})`);
  }
  return out;
}

/**
 * What a backslash escape in double quotes stands for. Any other backslash is kept as it is, as
 * common dotenv parsers do: `"C:\Users\me"` stays `C:\Users\me`.
 */
const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

function valueOf(raw: string, at: string): string {
  const rest = raw.trimStart();
  // Only a comment after the `=`: `TOKEN= # fill in later` is empty.
  if (rest.startsWith("#") && rest !== raw) return "";
  const quote = rest[0];
  if (quote === "'" || quote === '"') {
    let value = "";
    let i = 1;
    for (; i < rest.length; i += 1) {
      const char = rest[i];
      if (char === quote) break;
      if (quote === '"' && char === "\\" && i + 1 < rest.length) {
        i += 1;
        const next = rest[i];
        const escaped = ESCAPES[next ?? ""];
        value += escaped ?? `\\${next ?? ""}`;
        continue;
      }
      value += char ?? "";
    }
    if (i >= rest.length) throw new DotEnvError(`${at}: the value's quote isn't closed.`);
    const after = rest.slice(i + 1).trim();
    if (after !== "" && !after.startsWith("#")) {
      throw new DotEnvError(`${at}: there's more after the quoted value.`);
    }
    return value;
  }
  // Unquoted: a comment starts at a `#` after whitespace.
  return rest.replace(/\s+#.*$/, "").trim();
}
