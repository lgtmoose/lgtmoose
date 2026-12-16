import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_SNAPSHOT_BYTES,
  SETUP_EXIT,
  SETUP_PATHS,
  setupScript,
  setupSucceeded,
} from "./setup-container.js";
import {
  runCarrier,
  runSetupFetch,
  setupTaskIo,
  type SetupTaskDeps,
  type SetupTaskPaths,
} from "./setup-task.js";

const URLS = {
  checkout: "https://bucket.s3.example/runs/r/checkout.tar.gz?X-Amz-Signature=a",
  setup: "https://bucket.s3.example/runs/r/verify-setup.json?X-Amz-Signature=b",
  work: "https://bucket.s3.example/runs/r/verify-work.tar.gz?X-Amz-Signature=c",
};
const FETCH_URLS = JSON.stringify({ checkout: URLS.checkout, setup: URLS.setup });
const CARRIER_URLS = JSON.stringify({ work: URLS.work });
const SETUP = { version: 1, commands: ["pnpm install --frozen-lockfile", "echo 'it''s done'"] };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "verify-setup-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pathsIn(root: string): SetupTaskPaths {
  return {
    work: join(root, "work"),
    checkout: join(root, "work", "checkout"),
    home: join(root, "work", "home"),
    dir: join(root, "work", "run"),
    script: join(root, "work", "run", "setup.sh"),
    exit: join(root, "work", "run", "setup.exit"),
    archive: join(root, "work", "checkout.tar.gz"),
    snapshot: join(root, "carrier-tmp", "work.tar.gz"),
  };
}

function harness(options: { setup?: string; checkoutStatus?: number; maxBytes?: number } = {}) {
  const requests: string[] = [];
  const uploads: { url: string; bytes: number; body: Buffer }[] = [];
  const paths = pathsIn(dir);
  const deps: SetupTaskDeps = {
    fetch: (async (url: string) => {
      requests.push(url);
      if (url === URLS.setup) return new Response(options.setup ?? JSON.stringify(SETUP));
      if (url === URLS.checkout) {
        return new Response("archive bytes", { status: options.checkoutStatus ?? 200 });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch,
    extract: async (archive, to) => {
      expect(await readFile(archive, "utf8")).toBe("archive bytes");
      await mkdir(to, { recursive: true });
      await writeFile(join(to, "package.json"), "{}");
    },
    pack: setupTaskIo.pack,
    upload: async (url, file, bytes) => {
      uploads.push({ url, bytes, body: await readFile(file) });
    },
    paths,
    maxSnapshotBytes: options.maxBytes ?? MAX_SNAPSHOT_BYTES,
    log: () => undefined,
  };
  return { deps, requests, uploads, paths };
}

/** The entries of a gzip tarball, as `tar -tvzf` lists them. */
function listing(archive: string): string[] {
  const listed = spawnSync("tar", ["-tvzf", archive], { encoding: "utf8" });
  expect(listed.status).toBe(0);
  return listed.stdout.trim().split("\n");
}

describe("setupScript", () => {
  it("runs each command with /bin/sh -c in the checkout, quoted, stopping at the first failure", () => {
    expect(setupScript({ version: 1, commands: SETUP.commands })).toBe(
      [
        "set -e",
        "cd '/work/checkout'",
        "/bin/sh -c 'pnpm install --frozen-lockfile'",
        `/bin/sh -c 'echo '\\''it'\\'''\\''s done'\\'''`,
        "",
      ].join("\n"),
    );
  });

  it("runs as sh runs it: a failing command ends the script with its status", async () => {
    const script = setupScript(
      { version: 1, commands: ["echo one > out", "exit 3", "echo never > never"] },
      dir,
    );
    const ran = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8" });
    expect(ran.status).toBe(3);
    expect(await readFile(join(dir, "out"), "utf8")).toBe("one\n");
    await expect(lstat(join(dir, "never"))).rejects.toThrow();
  });

  it("takes only `echo $?`'s 0 as success", () => {
    expect(setupSucceeded("0\n")).toBe(true);
    for (const text of [undefined, "", "0", "1\n", "00\n", "0\n0\n"]) {
      expect(setupSucceeded(text)).toBe(false);
    }
  });

  it("keeps home and every cache under /work, which the carrier packs", () => {
    expect(SETUP_PATHS.home.startsWith("/work/")).toBe(true);
    expect(SETUP_PATHS.checkout).toBe("/work/checkout");
  });
});

describe("runSetupFetch: the setup input and the checkout in, and the setup script", () => {
  it("unpacks the checkout, writes the script for the owner only, and makes home", async () => {
    const { deps, requests, paths } = harness();
    expect(await runSetupFetch(deps, FETCH_URLS)).toBe(0);
    expect(requests.sort()).toEqual([URLS.checkout, URLS.setup].sort());
    expect(await readFile(paths.script, "utf8")).toBe(
      setupScript({ version: 1, commands: SETUP.commands }, paths.checkout),
    );
    expect((await lstat(paths.script)).mode & 0o777).toBe(0o600);
    expect((await lstat(paths.home)).isDirectory()).toBe(true);
    expect(await readFile(join(paths.checkout, "package.json"), "utf8")).toBe("{}");
    // The download is removed once unpacked: it isn't packed again.
    await expect(lstat(paths.archive)).rejects.toThrow();
  });

  it("takes only its two URLs", async () => {
    const { deps } = harness();
    for (const urls of [
      { checkout: URLS.checkout },
      { checkout: URLS.checkout, setup: URLS.setup, input: URLS.setup },
      { checkout: "file:///etc/passwd", setup: URLS.setup },
    ]) {
      await expect(runSetupFetch(deps, JSON.stringify(urls))).rejects.toThrow();
    }
  });

  it("fails, writing no script, on a checkout it can't fetch or an input it can't take", async () => {
    const missing = harness({ checkoutStatus: 403 });
    await expect(runSetupFetch(missing.deps, FETCH_URLS)).rejects.toThrow(
      "GET /runs/r/checkout.tar.gz failed with HTTP 403.",
    );
    await expect(lstat(missing.paths.script)).rejects.toThrow();
    for (const setup of [
      JSON.stringify({ version: 1, commands: [] }),
      JSON.stringify({ version: 1, commands: ["ok"], env: { API_KEY: "x" } }),
      JSON.stringify({ version: 1, commands: ["a\0b"] }),
      JSON.stringify({ version: 2, commands: ["ok"] }),
    ]) {
      const bad = harness({ setup });
      const error = await runSetupFetch(bad.deps, FETCH_URLS).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error, setup).toBeInstanceOf(Error);
      // Never a command in the message.
      expect(String(error)).not.toContain("a\0b");
      await expect(lstat(bad.paths.script)).rejects.toThrow();
    }
  });
});

describe("runCarrier: /work out, once setup has stopped", () => {
  async function setUpWork(paths: SetupTaskPaths, exit: string | undefined) {
    await mkdir(paths.checkout, { recursive: true });
    await mkdir(join(paths.home, ".cache"), { recursive: true });
    await mkdir(paths.dir, { recursive: true });
    await writeFile(join(paths.checkout, "package.json"), "{}");
    await writeFile(join(paths.home, ".cache", "pkg"), "cached");
    await writeFile(paths.script, "set -e\n");
    if (exit !== undefined) await writeFile(paths.exit, exit);
  }

  it("packs the checkout and home, not the setup script, and uploads them once", async () => {
    const { deps, uploads, paths } = harness();
    await setUpWork(paths, "0\n");
    expect(await runCarrier(deps, CARRIER_URLS)).toBe(SETUP_EXIT.uploaded);
    expect(uploads).toHaveLength(1);
    const [upload] = uploads;
    expect(upload?.url).toBe(URLS.work);
    expect(upload?.bytes).toBe(upload?.body.length);
    const archive = join(dir, "check.tar.gz");
    await writeFile(archive, upload?.body ?? Buffer.alloc(0));
    const names = listing(archive).map((line) => line.split(/\s+/).at(-1));
    expect(names).toEqual(expect.arrayContaining(["checkout/package.json", "home/.cache/pkg"]));
    expect(names.some((name) => name?.startsWith("run"))).toBe(false);
    // Removed once uploaded.
    await expect(lstat(paths.snapshot)).rejects.toThrow();
  });

  it("packs a symlink as a link, never what it points at", async () => {
    const { deps, uploads, paths } = harness();
    await setUpWork(paths, "0\n");
    const secret = join(dir, "outside");
    await writeFile(secret, "outside /work");
    await symlink(secret, join(paths.checkout, "link"));
    expect(await runCarrier(deps, CARRIER_URLS)).toBe(SETUP_EXIT.uploaded);
    const archive = join(dir, "check.tar.gz");
    await writeFile(archive, uploads[0]?.body ?? Buffer.alloc(0));
    const link = listing(archive).find((line) => line.includes("checkout/link"));
    expect(link).toMatch(/^l/);
    expect(link?.endsWith(`checkout/link -> ${secret}`)).toBe(true);
    expect(listing(archive).join("\n")).not.toContain("outside /work");
  });

  it("uploads nothing when setup failed, was stopped, or left no status", async () => {
    for (const exit of ["1\n", "", undefined]) {
      await rm(join(dir, "work"), { recursive: true, force: true });
      const { deps, uploads, paths } = harness();
      await setUpWork(paths, exit);
      expect(await runCarrier(deps, CARRIER_URLS), String(exit)).toBe(SETUP_EXIT.setupFailed);
      expect(uploads).toEqual([]);
    }
  });

  it("uploads nothing past the size cap", async () => {
    const { deps, uploads, paths } = harness({ maxBytes: 10 });
    await setUpWork(paths, "0\n");
    expect(await runCarrier(deps, CARRIER_URLS)).toBe(SETUP_EXIT.tooLarge);
    expect(uploads).toEqual([]);
    await expect(lstat(paths.snapshot)).rejects.toThrow();
    // Under S3's 5 GiB for one PUT.
    expect(MAX_SNAPSHOT_BYTES).toBeLessThan(5 * 1024 ** 3);
  });

  it("counts the pack as it's written and stops at the cap, writing no more (NIC-1870)", async () => {
    const { paths } = harness();
    await setUpWork(paths, "0\n");
    // Incompressible, so the pack is past the cap long before tar is done.
    await writeFile(join(paths.checkout, "big"), randomBytes(2 * 1024 * 1024));
    const archive = join(dir, "pack.tar.gz");
    expect(await setupTaskIo.pack(paths.work, ["checkout", "home"], archive, 64 * 1024)).toBe(
      undefined,
    );
    expect((await lstat(archive)).size).toBeLessThanOrEqual(64 * 1024);
    // Under the cap: the pack's size, as written.
    const size = await setupTaskIo.pack(paths.work, ["checkout", "home"], archive, 8 * 1024 ** 2);
    expect(size).toBe((await lstat(archive)).size);
    expect(listing(archive).some((line) => line.endsWith("checkout/big"))).toBe(true);
  });

  it("fails, as its own failure, when the pack can't be written", async () => {
    const { paths } = harness();
    await setUpWork(paths, "0\n");
    const archive = join(dir, "missing-dir", "pack.tar.gz");
    await expect(
      setupTaskIo.pack(paths.work, ["checkout", "home"], archive, MAX_SNAPSHOT_BYTES),
    ).rejects.toThrow();
  });

  it("fails when what it packs is gone, and takes only its one URL", async () => {
    const { deps, uploads, paths } = harness();
    await mkdir(paths.dir, { recursive: true });
    await writeFile(paths.exit, "0\n");
    await expect(runCarrier(deps, CARRIER_URLS)).rejects.toThrow(/tar exited/);
    expect(uploads).toEqual([]);
    for (const urls of [{}, { work: URLS.work, result: URLS.work }, { work: "ftp://x/y" }]) {
      await expect(runCarrier(deps, JSON.stringify(urls))).rejects.toThrow();
    }
  });
});

describe("the carrier's upload", () => {
  it("PUTs the file with its length, and fails on a refusal without the signature", async () => {
    const received: { method: string | undefined; length: string | undefined; body: Buffer }[] = [];
    let status = 200;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          method: req.method,
          length: req.headers["content-length"],
          body: Buffer.concat(chunks),
        });
        res.statusCode = status;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}/runs/r/verify-work.tar.gz?X-Amz-Signature=secret`;
      const file = join(dir, "work.tar.gz");
      await writeFile(file, "packed bytes");
      await setupTaskIo.upload(url, file, 12);
      expect(received).toEqual([
        { method: "PUT", length: "12", body: Buffer.from("packed bytes") },
      ]);
      status = 403;
      const error = await setupTaskIo.upload(url, file, 12).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(String(error)).toBe("Error: PUT /runs/r/verify-work.tar.gz failed with HTTP 403.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
