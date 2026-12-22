// A tiny shop for the verify-runner tests: no dependencies, one file. `bug: true` seeds a bug in
// the cart total. Run through working/server.mjs or seeded-bug/server.mjs.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { GRANDCHILD, boundLifetime } from "./lifetime.mjs";

const PRICE = 10;

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

// A host for third-party requests, from a query parameter: a name such as `refused.invalid`,
// which never resolves, so the browser's request is refused the way a deny-by-default network
// refuses it; or `127.0.0.1:<port>` with nothing listening.
function hostOf(value) {
  return value && /^[a-z0-9.-]+(:\d+)?$/.test(value) ? value : "";
}

// Third-party assets: a stylesheet, an image and a script, the kind of requests (fonts,
// analytics) that a refused host shouldn't turn into an excuse for a failure.
function assets(host) {
  if (!host) return "";
  const base = `http://${host}`;
  return `<link rel="stylesheet" href="${base}/fonts.css"><img alt="" src="${base}/pixel.gif"><script src="${base}/analytics.js"></script>`;
}

function home(bug, assetHost) {
  // The seeded bug: the total counts one item too many.
  const total = bug ? "(quantity + 1) * price" : "quantity * price";
  return page(
    "Moose shop",
    `${assets(assetHost)}<h1>Moose shop</h1>
<form id="cart" onsubmit="return false">
  <label for="qty">Quantity</label><input id="qty" type="number" value="1" min="1">
  <label for="size">Size</label>
  <select id="size"><option value="s">Small</option><option value="l">Large</option></select>
  <button type="submit">Add to cart</button>
</form>
<p data-testid="total">Total: 0</p>
<p data-testid="size">Size: none</p>
<a href="/cart">View cart</a>
<script>
  const price = ${PRICE};
  const assetBase = ${JSON.stringify(assetHost ? `http://${assetHost}` : "")};
  document.getElementById("cart").addEventListener("submit", () => {
    // A tracking pixel on every add to cart, from the third-party host.
    if (assetBase) new Image().src = assetBase + "/track.gif?event=add";
    const quantity = Number(document.getElementById("qty").value);
    const size = document.getElementById("size");
    document.querySelector("[data-testid=total]").textContent = "Total: " + (${total});
    document.querySelector("[data-testid=size]").textContent =
      "Size: " + size.options[size.selectedIndex].text;
  });
</script>`,
  );
}

const cart = page("Cart", `<h1>Your cart</h1><a href="/">Back to the shop</a>`);

// Loads offers from a partner service on another host and says whether it could. `via` picks
// how: `fetch` (the default), `websocket`, `frame` (an iframe that the page's own text doesn't
// depend on) or `beacon` (a `navigator.sendBeacon` ping, which the text doesn't depend on
// either). `images` first loads that many images from distinct hosts under the partner's, two
// from each, then the offers with a synchronous XHR in the `load` handler, whatever `via` says: a
// navigation that waits for `load` ends only once every image and the offers have loaded or failed.
function partner(host, via, images) {
  const base = `${host}`;
  const pictures = Array.from(
    { length: Math.min(Number(images) || 0, 200) },
    (_, i) =>
      `<img alt="" src="http://img${i}.${base}/p.gif"><img alt="" src="http://img${i}.${base}/q.gif">`,
  ).join("");
  const loaders = {
    fetch: `setTimeout(() => fetch("http://${base}/offers").then(loaded, unavailable), 0);`,
    websocket: `const socket = new WebSocket("ws://${base}/offers"); socket.onopen = loaded; socket.onerror = unavailable;`,
    beacon: `navigator.sendBeacon("http://${base}/beacon", "seen");`,
    frame: `document.body.insertAdjacentHTML("beforeend", '<iframe src="http://${base}/offers"></iframe>');`,
  };
  const afterImages = `addEventListener("load", () => {
    const request = new XMLHttpRequest();
    request.open("GET", "http://${base}/offers", false);
    try { request.send(); loaded(); } catch { unavailable(); }
  });`;
  const loader = images ? afterImages : (loaders[via] ?? loaders.fetch);
  return page(
    "Partner",
    `<h1>Partner offers</h1>${pictures}<p data-testid="partner">Partner: loading</p>
<script>
  const shown = (text) => () => { document.querySelector("[data-testid=partner]").textContent = text; };
  const loaded = shown("Partner: loaded");
  const unavailable = shown("Partner: unavailable");
  ${loader}
</script>`,
  );
}

// A page that writes `mb` megabytes of text to the console and shows a short heading.
function big(mb) {
  const size = Math.min(Number(mb) || 1, 32) * 1024 * 1024;
  return page("Big", `<h1>Big page</h1><script>console.error("x".repeat(${size}));</script>`);
}

// A page for the runner's own checks: `errors` console errors, `fails` requests that answer 404,
// and an uncaught error with `throw=1`. It has a search box that shows what was searched on
// Enter, a banner that buttons hide or remove, and is taller than the viewport.
function lab(errors, fails, raise) {
  const count = (value) => Math.min(Number(value) || 0, 500);
  return page(
    "Lab",
    `<h1>Lab</h1>
<label for="q">Search</label><input id="q">
<p data-testid="searched">Searched: nothing</p>
<p id="banner">Sale today</p>
<button id="hide">Hide banner</button><button id="remove">Remove banner</button>
<div style="height: 3000px"></div><p>Page end</p>
<script>
  for (let i = 0; i < ${count(errors)}; i++) console.error("lab error " + i);
  for (let i = 0; i < ${count(fails)}; i++) fetch("/missing/" + i).catch(() => {});
  if (${raise === "1"}) setTimeout(() => { throw new Error("lab exploded"); }, 0);
  document.getElementById("q").addEventListener("keydown", (event) => {
    if (event.key === "Enter")
      document.querySelector("[data-testid=searched]").textContent = "Searched: " + event.target.value;
  });
  document.getElementById("hide").onclick = () => { document.getElementById("banner").style.display = "none"; };
  document.getElementById("remove").onclick = () => document.getElementById("banner").remove();
</script>`,
  );
}

// The app exits 50 ms after it serves this page. The page shows "Leaving" for half a second, so
// a scenario can wait past the exit.
const exitPage = page(
  "Bye",
  `<h1>Bye</h1><p id="leaving">Leaving</p>
<script>setTimeout(() => document.getElementById("leaving").remove(), 500);</script>`,
);

export function serveShop({ bug = false } = {}) {
  boundLifetime();
  const port = Number(process.argv[2]);
  // With a file named in argv[3], fork a child that would outlive the shop if the runner killed
  // only the process it started, and write its pid there.
  if (process.argv[3]) {
    const child = spawn(process.execPath, ["-e", GRANDCHILD], {
      stdio: "ignore",
    });
    writeFileSync(process.argv[3], String(child.pid));
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status, type, body) => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    if (url.pathname === "/")
      return send(200, "text/html", home(bug, hostOf(url.searchParams.get("asset"))));
    if (url.pathname === "/cart") return send(200, "text/html", cart);
    if (url.pathname === "/partner")
      return send(
        200,
        "text/html",
        partner(
          hostOf(url.searchParams.get("host")),
          url.searchParams.get("via"),
          url.searchParams.get("images"),
        ),
      );
    if (url.pathname === "/big") return send(200, "text/html", big(url.searchParams.get("mb")));
    if (url.pathname === "/lab")
      return send(
        200,
        "text/html",
        lab(
          url.searchParams.get("errors"),
          url.searchParams.get("fails"),
          url.searchParams.get("throw"),
        ),
      );
    if (url.pathname === "/exit") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(exitPage, () => setTimeout(() => process.exit(3), 50));
    }
    if (url.pathname === "/health") return send(200, "application/json", '{"ok":true}');
    if (url.pathname === "/admin") return send(403, "text/plain", "forbidden");
    return send(404, "text/plain", "not found");
  });
  server.listen(port, "127.0.0.1", () => console.log(`shop listening on ${port}`));
}
