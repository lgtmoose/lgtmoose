import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { coworkerSchema } from "@lgtmoose/config";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import { FINISH_MS } from "../worker-lambda.js";
import { secretFile } from "./secrets.js";

/**
 * The coworker's compose file (NIC-1929): each service is locked down, Postgres is reached only
 * on the internal network, only the chat service publishes a port, on 127.0.0.1, and the
 * services read their secrets as the code expects them.
 */

interface Service {
  image?: string;
  build?: { context: string; dockerfile: string };
  command?: string[];
  environment?: Record<string, string>;
  ports?: string[];
  networks?: string[];
  secrets?: string[];
  read_only?: boolean;
  security_opt?: string[];
  cap_drop?: string[];
  stop_grace_period?: string;
  depends_on?: Record<string, { condition: string }>;
  volumes?: unknown[];
  logging?: { driver: string; options: Record<string, string> };
}
interface Compose {
  services: Record<string, Service>;
  secrets: Record<string, { file: string }>;
  networks: Record<string, { internal?: boolean } | null>;
}

const deployDir = new URL("../../../../deploy/coworker/", import.meta.url);
const compose = parse(readFileSync(new URL("compose.yaml", deployDir), "utf8"), {
  merge: true,
}) as Compose;

const service = (name: string): Service => {
  const found = compose.services[name];
  if (found === undefined) throw new Error(`no ${name} service`);
  return found;
};

describe("the coworker's compose file (NIC-1929)", () => {
  it("runs the chat and worker services from the coworker's image, by their entry files", () => {
    expect(Object.keys(compose.services).sort()).toEqual(["chat", "postgres", "worker"]);
    for (const [name, entry] of [
      ["chat", "start-chat"],
      ["worker", "start-worker"],
    ] as const) {
      const found = service(name);
      expect(found.build?.dockerfile).toBe("apps/coworker/Dockerfile");
      expect(found.command).toEqual(["node", `/app/dist/local/${entry}.js`]);
      // The entry file the image's build makes it from.
      expect(existsSync(fileURLToPath(new URL(`./${entry}.ts`, import.meta.url)))).toBe(true);
    }
  });

  it("locks down the coworker's services", () => {
    for (const name of ["chat", "worker"]) {
      const found = service(name);
      expect(found.read_only, name).toBe(true);
      expect(found.security_opt, name).toEqual(["no-new-privileges:true"]);
      expect(found.cap_drop, name).toEqual(["ALL"]);
    }
  });

  it("caps every service's logs, which hold Slack user ids (NIC-2465)", () => {
    for (const [name, found] of Object.entries(compose.services)) {
      expect(found.logging, name).toEqual({
        driver: "json-file",
        options: { "max-size": "10m", "max-file": "5" },
      });
    }
  });

  it("keeps Postgres on the internal network, and publishes only the chat port, on 127.0.0.1", () => {
    expect(compose.networks.db).toEqual({ internal: true });
    expect(service("postgres").networks).toEqual(["db"]);
    expect(service("postgres").ports).toBeUndefined();
    expect(service("worker").ports).toBeUndefined();
    expect(service("chat").ports).toEqual(["127.0.0.1:${COWORKER_HTTP_PORT:-8080}:8080"]);
    expect(service("chat").environment?.COWORKER_PORT).toBe("8080");
  });

  it("names each secret as the services read it, and turns off TLS only for its own Postgres", () => {
    for (const name of ["chat", "worker"]) {
      const env = service(name).environment ?? {};
      const secrets = service(name).secrets ?? [];
      const named = Object.entries(env)
        .filter(([key]) => key.endsWith("_SECRET_ARN"))
        .map(([, value]) => value);
      expect(named.sort(), name).toEqual([...secrets].sort());
      for (const secret of named) {
        // Docker mounts each at /run/secrets/<name>, where the services look.
        expect(secretFile("/run/secrets", secret)).toBe(`/run/secrets/${secret}`);
        expect(compose.secrets[secret]?.file).toBe(`./secrets/${secret}`);
      }
      expect(env.COWORKER_SECRETS_DIR).toBe("/run/secrets");
      expect(env.COWORKER_DATABASE_TLS).toBe("off");
      expect(env.COWORKER_DATABASE_NAME).toBe("coworker");
    }
    expect(service("postgres").environment?.POSTGRES_DB).toBe("coworker");
  });

  it("gives the worker time to finish a turn on a stop", () => {
    const grace = service("worker").stop_grace_period ?? "";
    const minutes = /^\$\{COWORKER_STOP_GRACE_PERIOD:-(\d+)m\}$/.exec(grace)?.[1];
    const defaultTurnMs = coworkerSchema.parse({}).caps.maxSeconds * 1000;
    expect(Number(minutes) * 60_000).toBeGreaterThanOrEqual(defaultTurnMs + FINISH_MS);
  });

  it("mounts the config read-only, and never makes a directory where it is missing", () => {
    for (const name of ["chat", "worker"]) {
      expect(service(name).volumes, name).toEqual([
        {
          type: "bind",
          source: "./coworker.config.json",
          target: "/config/coworker.config.json",
          read_only: true,
          bind: { create_host_path: false },
        },
      ]);
      expect(service(name).environment?.COWORKER_CONFIG_FILE).toBe("/config/coworker.config.json");
    }
  });

  it("keeps the operator's secrets, config and settings out of the image's build", () => {
    const ignored = readFileSync(new URL("../../../../.dockerignore", import.meta.url), "utf8")
      .split("\n")
      .map((line) => line.trim());
    for (const path of ["secrets", "coworker.config.json", ".env"]) {
      expect(ignored).toContain(`deploy/coworker/${path}`);
    }
  });

  it("checks Postgres over TCP, as the services reach it", () => {
    expect(JSON.stringify(compose.services.postgres)).toContain("pg_isready -h 127.0.0.1");
  });

  it("starts the chat service once the worker has started, which applies the migrations", () => {
    expect(service("chat").depends_on?.worker).toEqual({ condition: "service_started" });
  });

  it("ships an example config the coworker takes", () => {
    const example: unknown = JSON.parse(
      readFileSync(new URL("coworker.config.example.json", deployDir), "utf8"),
    );
    expect(coworkerSchema.parse(example).enabled).toBe(true);
  });
});
