import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Docker, socketTransport, type DockerTransport } from "./docker.js";
import { cleanUpStopped, killSandboxes } from "./sandbox.js";
import { readTar, writeTar } from "./tar.js";

/**
 * The sandbox container settings against a real Docker daemon: read-only root filesystem, no
 * route out of its internal network, files in and out of its batch volume, and removal. Runs
 * when LGTMOOSE_TEST_DOCKER is set (CI's compose job), with LGTMOOSE_TEST_IMAGE pulled first and
 * LGTMOOSE_TEST_WORK_IMAGE built: the same with a user other than root and `WORKDIR /work`, as the
 * sandbox image has.
 */
const enabled = process.env.LGTMOOSE_TEST_DOCKER === "1";
const image = process.env.LGTMOOSE_TEST_IMAGE ?? "busybox:1.37";
const workImage = process.env.LGTMOOSE_TEST_WORK_IMAGE ?? "lgtmoose-test-work";
const NETWORK = `lgtmoose-test-sandbox-${process.pid}`;

describe.skipIf(!enabled)("sandbox containers on Docker", () => {
  let transport: DockerTransport;
  let docker: Docker;

  beforeAll(async () => {
    transport = socketTransport(process.env.DOCKER_SOCKET ?? "/var/run/docker.sock");
    docker = new Docker(transport);
    const reply = await transport({
      method: "POST",
      path: "/v1.43/networks/create",
      body: JSON.stringify({ Name: NETWORK, Internal: true }),
    });
    expect(reply.status).toBe(201);
  }, 60_000);

  afterAll(async () => {
    for (const { id } of await docker.listByLabel(`lgtmoose.test=${NETWORK}`)) {
      await docker.remove(id);
    }
    await transport({ method: "DELETE", path: `/v1.43/networks/${NETWORK}` });
  });

  it("refuses a network that isn't internal", async () => {
    await expect(docker.networkExists("bridge")).rejects.toThrow(/isn't internal/);
    expect(await docker.networkExists(NETWORK)).toBe(true);
    expect(await docker.networkExists("lgtmoose-no-such-network")).toBe(false);
  });

  it("runs locked down, reads its batch and hands back what it wrote", async () => {
    const script = [
      "cat /batch/io/input.json > /batch/io/output.json",
      "touch /rootfs-probe 2>/dev/null && echo rootfs-writable >> /batch/io/output.json",
      "wget -q -T 3 -O /dev/null http://1.1.1.1 2>/dev/null && echo network-open >> /batch/io/output.json",
      "ln -s /etc/passwd /batch/io/link",
      "exit 0",
    ].join("; ");
    const id = await docker.createSandbox({
      image,
      network: NETWORK,
      env: { LGTMOOSE_PROVIDER: "test" },
      batchPath: "/batch",
      memoryBytes: 256 * 1024 * 1024,
      cpus: 0.5,
      name: `lgtmoose-test-${process.pid}-${Date.now()}`,
      labels: { "lgtmoose.test": NETWORK },
      command: ["sh", "-c", script],
    });
    try {
      await docker.putArchive(
        id,
        "/batch",
        writeTar([
          { name: "io", mode: 0o777, uid: 0, gid: 0 },
          { name: "io/input.json", body: Buffer.from("hello"), mode: 0o644, uid: 0, gid: 0 },
        ]),
      );
      await docker.start(id);
      expect(await docker.wait(id, 60_000)).toBe(0);
      const archive = await docker.getArchive(id, "/batch/io");
      expect(archive).toBeDefined();
      const files = readTar(archive ?? Buffer.alloc(0), 1_000_000);
      // Exactly what it was given: it couldn't write its root filesystem or reach out.
      expect(files.get("io/output.json")?.toString()).toBe("hello");
      // The symlink it made isn't handed back as a file.
      expect(files.has("io/link")).toBe(false);
    } finally {
      await docker.remove(id);
    }
    const left = await docker.listByLabel(`lgtmoose.test=${NETWORK}`);
    expect(left.map((container) => container.id)).not.toContain(id);
  }, 120_000);

  it("lets the image's own user write to /work and /tmp (NIC-2525)", async () => {
    const id = await docker.createSandbox({
      image: workImage,
      network: NETWORK,
      env: {},
      batchPath: "/batch",
      memoryBytes: 256 * 1024 * 1024,
      cpus: 0.5,
      name: `lgtmoose-test-${process.pid}-work`,
      labels: { "lgtmoose.test": NETWORK },
      command: ["sh", "-c", "id -u; touch /work/probe /tmp/probe && echo written"],
    });
    await docker.start(id);
    expect(await docker.wait(id, 60_000)).toBe(0);
    const logs = await docker.logs(id);
    expect(logs).toContain("10001");
    expect(logs).toContain("written");
  }, 120_000);

  it("kills a runner's sandboxes and copies a refreshed sign-in out of each (NIC-2521)", async () => {
    const runner = `${NETWORK}-stopped`;
    const make = async (what: string, script: string) => {
      const id = await docker.createSandbox({
        image,
        network: NETWORK,
        env: {},
        batchPath: "/batch",
        memoryBytes: 256 * 1024 * 1024,
        cpus: 0.5,
        name: `lgtmoose-test-${process.pid}-${what}`,
        labels: {
          "lgtmoose.test": NETWORK,
          "lgtmoose.sandbox": "1",
          "lgtmoose.runner": runner,
          "lgtmoose.refresh": `runs/${what}/refresh`,
        },
        command: ["sh", "-c", `mkdir /batch/io; cd /batch/io; ${script}; echo written; sleep 300`],
      });
      await docker.start(id);
      await vi.waitFor(async () => expect(await docker.logs(id)).toContain("written"), 30_000);
    };
    /** How many of them no longer run. */
    const stopped = async () => {
      const filters = JSON.stringify({ label: [`lgtmoose.runner=${runner}`], status: ["exited"] });
      const path = `/v1.43/containers/json?filters=${encodeURIComponent(filters)}`;
      const { body } = await transport({ method: "GET", path });
      return (JSON.parse(body.toString()) as unknown[]).length;
    };
    const file = (what: string) => `runs%2F${what}%2Frefresh`;
    await make("plain", `echo signed-in > ${file("plain")}`);
    await make("link", `ln -s /etc/passwd ${file("link")}`);
    await make("directory", `mkdir ${file("directory")}; echo x > ${file("directory")}/x`);
    await make("large", `head -c 50000000 /dev/zero > ${file("large")}`);
    await make("none", "true");

    // Only its own: another runner's still run.
    await killSandboxes(docker, `${runner}-other`);
    expect(await stopped()).toBe(0);
    await killSandboxes(docker, runner);
    // They're gone once a kill answers, but the daemon's list may trail by a moment.
    await expect.poll(stopped).toBe(5);
    const stored: [string, string][] = [];
    const logs: string[] = [];
    await cleanUpStopped(
      {
        // Only this test's: other sandboxes on this daemon aren't its to remove.
        docker: {
          listByLabel: () => docker.listByLabel(`lgtmoose.runner=${runner}`),
          kill: (...args) => docker.kill(...args),
          getArchive: (...args) => docker.getArchive(...args),
          remove: (id) => docker.remove(id),
        },
        store: { putText: async (key, body) => void stored.push([key, body]) },
        log: (message) => logs.push(message),
      },
      "another-runner",
      new Set(),
      async () => logs.push("recovered"),
    );
    expect(stored).toEqual([["runs/plain/refresh", "signed-in\n"]]);
    expect(logs.sort()).toEqual([
      "recovered",
      "refreshed sign-in copied out of a sandbox",
      "refreshed sign-in not copied out of a sandbox",
    ]);
    expect(await docker.listByLabel(`lgtmoose.runner=${runner}`)).toEqual([]);
  }, 120_000);
});
