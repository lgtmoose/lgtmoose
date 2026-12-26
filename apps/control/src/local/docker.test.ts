import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Docker, socketTransport } from "./docker.js";

/** The Docker socket's limits on one call (NIC-2521), against a daemon that answers as told. */
let server: Server | undefined;
let dir = "";

async function daemon(answer: RequestListener): Promise<Docker> {
  dir = await mkdtemp(join(tmpdir(), "lgtmoose-docker-"));
  const path = join(dir, "d.sock");
  const started = createServer(answer);
  server = started;
  await new Promise<void>((resolve) => started.listen(path, resolve));
  return new Docker(socketTransport(path));
}

afterEach(async () => {
  server?.closeAllConnections();
  server?.close();
  await rm(dir, { recursive: true, force: true });
});

describe("getArchive's limits", () => {
  it("takes a reply up to maxBytes, and stops reading a longer one", async () => {
    let closed = false;
    const docker = await daemon((req, res) => {
      if (req.url?.includes("small") === true) {
        res.end("x".repeat(1000));
        return;
      }
      // Never ends: only the limit does.
      const more = setInterval(() => res.write("x".repeat(400)), 5);
      res.on("close", () => {
        clearInterval(more);
        closed = true;
      });
    });
    expect(await docker.getArchive("c", "/small", { maxBytes: 1000 })).toHaveLength(1000);
    await expect(docker.getArchive("c", "/endless", { maxBytes: 1000 })).rejects.toThrow(
      "over 1000 bytes",
    );
    await expect.poll(() => closed).toBe(true);
  });

  it("ends when its signal does, before the reply or in the middle of it", async () => {
    const docker = await daemon((req, res) => {
      if (req.url?.includes("started") === true) res.write("x");
    });
    for (const path of ["/silent", "/started"]) {
      const signal = AbortSignal.timeout(100);
      await expect(docker.getArchive("c", path, { signal })).rejects.toThrow();
    }
    await expect(docker.kill("c", AbortSignal.timeout(100))).rejects.toThrow();
  });
});
