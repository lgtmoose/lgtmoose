import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

/**
 * Verify runs under docker compose (NIC-1321): their own proxy, allowlist and network, apart
 * from the review sandboxes', and none of it without the `verify` profile.
 */

interface Service {
  build?: unknown;
  profiles?: string[];
  environment?: Record<string, string>;
  networks?: Record<string, unknown> | string[];
  volumes?: string[];
}
interface Compose {
  services: Record<string, Service>;
  networks: Record<string, { name?: string; internal?: boolean } | null>;
}

const compose = parse(
  readFileSync(
    fileURLToPath(new URL("../../../../deploy/compose/compose.yaml", import.meta.url)),
    "utf8",
  ),
) as Compose;

const service = (name: string): Service => {
  const found = compose.services[name];
  if (found === undefined) throw new Error(`no ${name} service`);
  return found;
};
const networksOf = (name: string): string[] => {
  const networks = service(name).networks ?? [];
  return Array.isArray(networks) ? networks : Object.keys(networks);
};

describe("verify runs in compose.yaml", () => {
  it("starts nothing for them without the verify profile", () => {
    const verifyServices = Object.entries(compose.services).filter(([name]) =>
      name.startsWith("verify-"),
    );
    expect(verifyServices.map(([name]) => name).sort()).toEqual([
      "verify-egress-proxy",
      "verify-runner",
    ]);
    expect(service("verify-egress-proxy").profiles).toEqual(["verify"]);
    // The runner image is built only: nothing in compose runs it.
    expect(service("verify-runner").profiles).toEqual(["verify-build"]);
  });

  it("gives them their own internal network, which no review service joins", () => {
    expect(compose.networks.verify).toEqual({ name: "lgtmoose-verify", internal: true });
    expect(compose.networks.sandbox?.name).toBe("lgtmoose-sandbox");
    expect(networksOf("verify-egress-proxy").sort()).toEqual(["egress", "verify"]);
    for (const name of Object.keys(compose.services)) {
      if (name === "verify-egress-proxy") continue;
      expect(networksOf(name), name).not.toContain("verify");
    }
  });

  it("allows verify hosts only through the verify proxy, and model APIs only through the other", () => {
    expect(service("verify-egress-proxy").environment).toEqual({
      ALLOWED_HOSTS: "${LGTMOOSE_VERIFY_HOSTS:-}",
    });
    expect(service("egress-proxy").environment?.ALLOWED_HOSTS).toMatch(
      /^\$\{LGTMOOSE_EGRESS_HOSTS/,
    );
    expect(networksOf("egress-proxy")).not.toContain("verify");
  });

  it("builds the verify proxy's image like the egress proxy's, so a fresh host doesn't pull it", () => {
    expect(service("verify-egress-proxy").build).toEqual(service("egress-proxy").build);
    expect(service("verify-egress-proxy").build).toBeDefined();
  });

  it("mounts no secrets or host paths into the verify proxy", () => {
    expect(service("verify-egress-proxy").volumes).toBeUndefined();
  });
});
