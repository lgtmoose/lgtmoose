// A sign-in page that leaks whatever is typed into its password field, the way a careless app
// does: in a console error, in a failed request's query string, on the page (twice, so a
// selector for it matches two elements and Playwright's error lists them), and in its output.
import { createServer } from "node:http";
import { boundLifetime } from "../lifetime.mjs";

boundLifetime();

const page = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head><body>
<h1>Sign in</h1>
<form id="sign-in" onsubmit="return false">
  <label for="password">Password</label><input id="password" type="text">
  <button type="submit">Sign in</button>
</form>
<p data-testid="who">Nobody</p>
<p data-testid="echo"></p>
<script>
  document.getElementById("sign-in").addEventListener("submit", () => {
    const password = document.getElementById("password").value;
    console.error("sign-in failed for " + password);
    fetch("/api/sign-in?password=" + encodeURIComponent(password));
    document.querySelector("[data-testid=who]").textContent = "Signed in as " + password;
    document.querySelector("[data-testid=echo]").textContent = "Signed in as " + password;
  });
</script></body></html>`;

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(page);
  }
  if (url.pathname === "/health") return res.end("ok");
  if (url.pathname === "/api/sign-in") {
    console.log(`sign-in attempt with ${url.searchParams.get("password")}`);
    res.writeHead(401, { "content-type": "text/plain" });
    return res.end("no");
  }
  res.writeHead(404);
  res.end();
}).listen(Number(process.argv[2]), "127.0.0.1");
