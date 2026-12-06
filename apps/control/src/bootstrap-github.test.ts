import { GitHubError } from "@lgtmoose/poster";
import { describe, expect, it } from "vitest";
import { githubBootstrap } from "./bootstrap-github.js";

/** A client that answers `request` and `list` from fixed replies by path. */
function client(replies: Record<string, unknown>) {
  const answer = async (path: string) => {
    if (!(path in replies)) throw new GitHubError(404, "Not Found", "GET", path);
    return replies[path];
  };
  return {
    request: async (_method: string, path: string) => answer(path),
    list: async (path: string) => answer(path),
  } as unknown as Parameters<typeof githubBootstrap>[0];
}

const user = (login: string, type = "User") => ({ login, type });

describe("githubBootstrap", () => {
  it("reads review threads oldest first, with the comment each reply belongs to", async () => {
    const github = githubBootstrap(
      client({
        "/repos/acme/shop/pulls/7/comments": [
          {
            id: 12,
            user: user("dana-dev"),
            body: "No: we keep ?? like the server.",
            html_url: "u12",
            path: "src/a.ts",
            in_reply_to_id: 11,
          },
          {
            id: 11,
            user: user("some-reviewer[bot]", "Bot"),
            body: "Use || here.",
            html_url: "u11",
            path: "src/a.ts",
          },
        ],
        "/repos/acme/shop/pulls/7/reviews": [
          { id: 5, user: user("dana-dev"), body: "Looks fine overall.", html_url: "u5" },
        ],
      }),
      () => undefined,
    );
    expect(await github.comments("acme/shop", 7)).toEqual([
      {
        id: 11,
        pr: 7,
        author: "some-reviewer[bot]",
        authorIsBot: true,
        body: "Use || here.",
        url: "u11",
        path: "src/a.ts",
      },
      {
        id: 12,
        pr: 7,
        author: "dana-dev",
        authorIsBot: false,
        body: "No: we keep ?? like the server.",
        url: "u12",
        path: "src/a.ts",
        inReplyTo: 11,
      },
      {
        id: 5,
        pr: 7,
        author: "dana-dev",
        authorIsBot: false,
        body: "Looks fine overall.",
        url: "u5",
        review: true,
      },
    ]);
  });

  it("lists a directory's files, and none for a missing directory", async () => {
    const github = githubBootstrap(
      client({
        "/repos/acme/shop/contents/docs/conventions": [
          { type: "file", path: "docs/conventions/style.md" },
          { type: "dir", path: "docs/conventions/old" },
        ],
      }),
      () => undefined,
    );
    expect(await github.files("acme/shop", "docs/conventions")).toEqual([
      "docs/conventions/style.md",
    ]);
    expect(await github.files("acme/shop", ".github/rules")).toEqual([]);
  });

  it("lists a whole directory, for the caller to filter before it caps", async () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({
      type: "file",
      path: `rules/r${i}.mdc`,
    }));
    const github = githubBootstrap(
      client({ "/repos/acme/shop/contents/rules": entries }),
      () => undefined,
    );
    expect(await github.files("acme/shop", "rules")).toHaveLength(60);
  });

  it("never asks for a path that leaves the repository's contents", async () => {
    const asked: string[] = [];
    const recording = {
      request: async (_method: string, path: string) => {
        asked.push(path);
        throw new GitHubError(404, "Not Found", "GET", path);
      },
      list: async () => [],
    } as unknown as Parameters<typeof githubBootstrap>[0];
    const github = githubBootstrap(recording, () => undefined);
    expect(await github.file("acme/shop", "../../r2/contents/.env")).toBeUndefined();
    expect(await github.file("acme/shop", "/etc/passwd")).toBeUndefined();
    expect(await github.files("acme/shop", "docs/%2e%2e")).toEqual([]);
    expect(asked).toEqual([]);
    // A path inside it is asked for.
    expect(await github.file("acme/shop", ".github/CODEOWNERS")).toBeUndefined();
    expect(asked).toEqual(["/repos/acme/shop/contents/.github/CODEOWNERS"]);
  });
});
