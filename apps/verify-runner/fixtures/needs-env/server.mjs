// Needs SHOP_API_KEY. Without it, it prints its whole environment and exits, the way a careless
// app does, to show that the runner redacts every value. With it, it leaks the key every way an
// app might: in its output (raw, percent-encoded, base64, \u-escaped), on the page, in console
// errors, in a raw fetch (Chromium encodes only some characters), and in a GET form.
import { createServer } from "node:http";
import { boundLifetime } from "../lifetime.mjs";

boundLifetime();

const key = process.env.SHOP_API_KEY;
console.log("environment:", JSON.stringify(process.env));
if (!key) {
  console.error("SHOP_API_KEY is missing");
  process.exit(1);
}
const escaped = key
  .split("")
  .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
  .join("");
console.log(`key forms: ${encodeURI(key)} ${Buffer.from(key).toString("base64")} ${escaped}`);

// Values an app trims, or that a page's text collapses: a trailing space or carriage return,
// and a tab that the browser's innerText shows as one space.
console.log(
  `trimmed: ${(process.env.TRAILING_SPACE ?? "").trim()} ${(process.env.TRAILING_CR ?? "").trim()}`,
);

// The password split by characters JavaScript's \s counts as whitespace but the runner strips (a
// zero-width no-break space, a line separator), written as entities.
const db = process.env.DB_PASSWORD ?? "";
const split = (at, entity) => `${db.slice(0, at)}${entity}${db.slice(at)}`;

// The key's paragraph also holds a right-to-left override and a terminal escape, which a step's
// detail must not pass on.
const page = `<!doctype html><html><head><meta charset="utf-8"><title>Keys</title></head><body>
<h1>Key check</h1><p data-testid="tab">Tab: ${process.env.TAB_SECRET ?? ""}</p><p data-testid="split">Split: ${split(5, "&#xFEFF;")} and ${split(10, "&#x2028;")}</p><p data-testid="key">Key: \u202E${key}\u001B[31m</p>
<form action="/api/form" method="get"><input type="hidden" name="k" value="${key}"><button>Send</button></form>
<script>
  const key = ${JSON.stringify(key)};
  console.error("using key " + key + " with db ${process.env.DB_PASSWORD ?? ""}");
  console.error("as base64 " + btoa(key) + " and escaped ${escaped.replace(/\\/g, "\\\\")}");
  console.error("x".repeat(980) + key);
  fetch("/api/echo?key=" + key);
  // Characters that render as nothing (tag characters, separators, fillers, annotation marks),
  // around the key in the page and in the console.
  const hidden = String.fromCodePoint(0xe0041, 0x2028, 0xad, 0x180e, 0x3164, 0xffa0, 0xfff9);
  document.querySelector("[data-testid=key]").append(hidden);
  console.error("hidden" + hidden + key + hidden + "end");
</script></body></html>`;

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(page);
  }
  if (url.pathname === "/health") return res.end("ok");
  res.writeHead(500, { "content-type": "text/plain" });
  res.end(`failed for ${key}`);
}).listen(Number(process.argv[2]), "127.0.0.1");
