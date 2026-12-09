// Answers every connection one byte of its status line every 500 ms, and never finishes the
// headers: an app that a ready check with only an idle timeout would wait on for ever.
import { createServer } from "node:net";
import { boundLifetime } from "../lifetime.mjs";

boundLifetime();

const line = "HTTP/1.1 200 OK\r\nX-Slow: ";
createServer((socket) => {
  let at = 0;
  const timer = setInterval(() => socket.write(line[at++ % line.length] ?? "a"), 500);
  socket.on("close", () => clearInterval(timer));
  socket.on("error", () => clearInterval(timer));
}).listen(Number(process.argv[2]), "127.0.0.1", () => console.log("listening, slowly"));
