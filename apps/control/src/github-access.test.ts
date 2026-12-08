import { GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import { collaboratorPermission, collaboratorPermissionOrThrow } from "./github-access.js";

const target = { owner: "acme", repo: "shop" };
const failing = (status: number) => ({
  request: async () => {
    throw new GitHubError(status, "Not Found", "GET", "/repos/acme/shop/collaborators");
  },
});

describe("collaboratorPermission", () => {
  it("logs a login GitHub doesn't know (404) as unread, and gives no access", async () => {
    const logs: string[] = [];
    expect(
      await collaboratorPermission(failing(404), target, "ghost", (message) => logs.push(message)),
    ).toBe("none");
    expect(logs).toEqual(["collaborator permission unread"]);
  });

  it("reads role_name before permission", async () => {
    const client = {
      request: async <T>() => ({ permission: "write", role_name: "maintain" }) as T,
    };
    expect(await collaboratorPermission(client, target, "maya", () => {})).toBe("maintain");
  });
});

describe("collaboratorPermissionOrThrow", () => {
  it("gives no access for a 404 and throws on any other failure", async () => {
    expect(await collaboratorPermissionOrThrow(failing(404), target, "ghost")).toBe("none");
    await expect(collaboratorPermissionOrThrow(failing(502), target, "maya")).rejects.toThrow();
  });
});
