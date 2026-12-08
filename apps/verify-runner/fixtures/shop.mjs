// A tiny shop for the verify-runner tests: no dependencies, one file. `bug: true` seeds a bug in
// the cart total. Run through working/server.mjs or seeded-bug/server.mjs.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const PRICE = 10;

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

// Third-party assets from a port on loopback: a stylesheet, an image and a script, the kind of
// requests (fonts, analytics) that a refused host shouldn't turn into an excuse for a failure.
function assets(port) {
  if (!port) return "";
  const base = `http://127.0.0.1:${Number(port)}`;
  return `<link rel="stylesheet" href="${base}/fonts.css"><img alt="" src="${base}/pixel.gif"><script src="${base}/analytics.js"></script>`;
}

function home(bug, assetPort) {
  // The seeded bug: the total counts one item too many.
  const total = bug ? "(quantity + 1) * price" : "quantity * price";
  return page(
    "Moose shop",
    `${assets(assetPort)}<h1>Moose shop</h1>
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
  const assetBase = ${JSON.stringify(assetPort ? `http://127.0.0.1:${Number(assetPort)}` : "")};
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

// Loads data from a partner service on another origin (a port on loopback) and says whether it
// could. With nothing listening there, the browser's request is refused.
function partner(port) {
  return page(
    "Partner",
    `<h1>Partner offers</h1><p data-testid="partner">Partner: loading</p>
<script>
  fetch("http://127.0.0.1:${Number(port)}/offers")
    .then(() => { document.querySelector("[data-testid=partner]").textContent = "Partner: loaded"; })
    .catch(() => { document.querySelector("[data-testid=partner]").textContent = "Partner: unavailable"; });
</script>`,
  );
}

export function serveShop({ bug = false } = {}) {
  const port = Number(process.argv[2]);
  // With a file named in argv[3], fork a child that would outlive the shop if the runner killed
  // only the process it started, and write its pid there.
  if (process.argv[3]) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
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
      return send(200, "text/html", home(bug, url.searchParams.get("asset")));
    if (url.pathname === "/cart") return send(200, "text/html", cart);
    if (url.pathname === "/partner")
      return send(200, "text/html", partner(url.searchParams.get("port")));
    if (url.pathname === "/health") return send(200, "application/json", '{"ok":true}');
    if (url.pathname === "/admin") return send(403, "text/plain", "forbidden");
    return send(404, "text/plain", "not found");
  });
  server.listen(port, "127.0.0.1", () => console.log(`shop listening on ${port}`));
}
