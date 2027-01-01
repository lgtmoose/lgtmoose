import { GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import {
  collaboratorPermission,
  collaboratorPermissionOrThrow,
  latestBranchActivity,
} from "./github-access.js";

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

describe("latestBranchActivity (NIC-1987)", () => {
  const entry = {
    id: 1,
    before: "0".repeat(40),
    after: "c".repeat(40),
    ref: "refs/heads/fix/a&b",
    activity_type: "branch_creation",
    actor: { login: "maya", id: 5, type: "User" },
  };
  const replying = (reply: unknown) => {
    const paths: string[] = [];
    const request = async <T>(method: string, path: string) => {
      paths.push(`${method} ${path}`);
      return reply as T;
    };
    return { paths, client: { request } };
  };

  it("reads the newest entry of one branch, whatever its name", async () => {
    const { client, paths } = replying([entry]);
    expect(await latestBranchActivity(client, target, "fix/a&b")).toEqual({
      ref: "refs/heads/fix/a&b",
      type: "branch_creation",
      after: "c".repeat(40),
      actor: { login: "maya", type: "User" },
    });
    expect(paths).toEqual([
      "GET /repos/acme/shop/activity?ref=refs%2Fheads%2Ffix%2Fa%26b&direction=desc&per_page=1",
    ]);
  });

  it("names no actor when GitHub doesn't, and gives nothing for a branch with no activity", async () => {
    const unnamed = await latestBranchActivity(
      replying([{ ...entry, actor: null }]).client,
      target,
      "x",
    );
    expect(unnamed).not.toHaveProperty("actor");
    expect(await latestBranchActivity(replying([]).client, target, "x")).toBeUndefined();
  });

  it("throws on a failed read and on a reply it doesn't know", async () => {
    await expect(latestBranchActivity(failing(403), target, "x")).rejects.toThrow();
    await expect(latestBranchActivity(replying([{}]).client, target, "x")).rejects.toThrow();
  });
});
