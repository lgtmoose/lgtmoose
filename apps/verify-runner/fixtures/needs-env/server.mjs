// Needs SHOP_API_KEY. Without it, it prints its whole environment and exits, the way a careless
// app does, to show that the runner redacts every value. With it, the page shows the key, logs it
// to the console and puts it in a failing request's URL.
import { createServer } from "node:http";

const key = process.env.SHOP_API_KEY;
console.log("environment:", JSON.stringify(process.env));
if (!key) {
  console.error("SHOP_API_KEY is missing");
  process.exit(1);
}

const page = `<!doctype html><html><head><meta charset="utf-8"><title>Keys</title></head><body>
<h1>Key check</h1><p data-testid="key">Key: ${key}</p>
<script>
  console.error("using key ${key} with db ${process.env.DB_PASSWORD ?? ""}");
  fetch("/api/echo?key=" + encodeURIComponent(${JSON.stringify(key)}));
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
