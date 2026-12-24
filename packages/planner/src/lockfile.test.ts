import type { FileDiff, Hunk } from "@lgtmoose/git";
import { describe, expect, it } from "vitest";
import { BINARY_LOCKFILE_NOTE, clearedByRegistries, lockfileNotes } from "./lockfile.js";

function lockfile(removed: string[], added: string[], path = "package-lock.json"): FileDiff {
  let oldLine = 10;
  let newLine = 10;
  const hunk: Hunk = {
    oldStart: 10,
    oldLines: removed.length,
    newStart: 10,
    newLines: added.length,
    section: "",
    lines: [
      ...removed.map((text) => ({ kind: "del" as const, oldLine: oldLine++, text })),
      ...added.map((text) => ({ kind: "add" as const, newLine: newLine++, text })),
    ],
  };
  return {
    path,
    status: "modified",
    oldBlob: "a".repeat(40),
    newBlob: "b".repeat(40),
    submodule: false,
    moved: false,
    mechanical: false,
    binary: false,
    hunks: [hunk],
  };
}

const RESOLVED = (host: string) =>
  `      "resolved": "https://${host}/left-pad/-/left-pad-1.3.0.tgz",`;

describe("lockfileNotes", () => {
  it("notes a package resolved from an unknown host", () => {
    const file = lockfile(
      [RESOLVED("registry.npmjs.org"), '      "integrity": "sha512-AAA",'],
      [RESOLVED("evil.example.com"), '      "integrity": "sha512-BBB",'],
    );
    expect(lockfileNotes(file)).toEqual([
      "1 package resolves from evil.example.com, not a known registry (first at line 10)",
      "line 11: a checksum changed with no version change (version 1.3.0)",
    ]);
  });

  it("notes a checksum change for the same version", () => {
    const file = lockfile(
      ['      "integrity": "sha512-AAA",'],
      ['      "integrity": "sha512-BBB",'],
    );
    expect(lockfileNotes(file)).toEqual(["line 10: a checksum changed with no version change"]);
  });

  it("finds a checksum swap next to a legitimate bump in the same hunk", () => {
    const file = lockfile(
      [
        '      "version": "1.3.0",',
        '      "integrity": "sha512-AAA",',
        '      "version": "7.0.0",',
        '      "integrity": "sha512-CCC",',
      ],
      [
        '      "version": "1.3.1",',
        '      "integrity": "sha512-BBB",',
        '      "version": "7.0.0",',
        '      "integrity": "sha512-EVIL",',
      ],
    );
    expect(lockfileNotes(file)).toEqual([
      "line 13: a checksum changed with no version change (version 7.0.0)",
    ]);
  });

  it("doesn't mix up two packages with the same version", () => {
    const file = lockfile(
      [
        '    "node_modules/chalk": {',
        '      "version": "5.0.0",',
        '      "integrity": "sha512-AAA",',
      ],
      [
        '    "node_modules/colorette": {',
        '      "version": "5.0.0",',
        '      "integrity": "sha512-BBB",',
      ],
    );
    expect(lockfileNotes(file)).toEqual([]);
  });

  it("is quiet for an ordinary version bump from the registry", () => {
    const file = lockfile(
      [
        '      "version": "1.3.0",',
        RESOLVED("registry.npmjs.org"),
        '      "integrity": "sha512-AAA",',
      ],
      [
        '      "version": "1.3.1",',
        '      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.1.tgz",',
        '      "integrity": "sha512-BBB",',
      ],
    );
    expect(lockfileNotes(file)).toEqual([]);
  });

  it("says registries clears an unknown host it can list, and no other note", () => {
    const file = lockfile(
      ['  resolved "https://codeload.github.com/acme/dep/tar.gz/abc"', "      integrity sha512-A"],
      [
        '  resolved "http://npm.acme.internal/dep.tgz"',
        '  resolved "https://localhost/dep.tgz"',
        '  resolved "https://codeload.github.com/other/dep/tar.gz/abc"',
        "      integrity sha512-B",
      ],
    );
    const notes = [...lockfileNotes(file), BINARY_LOCKFILE_NOTE];
    expect(notes).toHaveLength(7);
    expect(notes.filter(clearedByRegistries)).toEqual([
      "1 package resolves from npm.acme.internal, not a known registry (first at line 10)",
      "1 package resolves from codeload.github.com, not a known registry (first at line 12)",
    ]);
  });

  it("notes git and ssh sources", () => {
    const file = lockfile([], ['  dep: "git+ssh://git@gitlab.example.org/team/dep.git#abc"']);
    expect(lockfileNotes(file)).toEqual([
      "1 package resolves from gitlab.example.org, not a known registry (first at line 10)",
    ]);
  });

  it("doesn't flag a Go dependency bump, where version and checksum share a line", () => {
    const file = lockfile(
      ["golang.org/x/net v0.20.0 h1:aaaa=", "golang.org/x/net v0.20.0/go.mod h1:bbbb="],
      ["golang.org/x/net v0.21.0 h1:cccc=", "golang.org/x/net v0.21.0/go.mod h1:dddd="],
      "go.sum",
    );
    expect(lockfileNotes(file)).toEqual([]);
  });

  it("flags a go.sum hash change for the same version", () => {
    const file = lockfile(
      ["golang.org/x/net v0.20.0 h1:aaaa="],
      ["golang.org/x/net v0.20.0 h1:zzzz="],
      "go.sum",
    );
    expect(lockfileNotes(file)).toEqual([
      "line 10: a checksum changed with no version change (version 0.20.0)",
    ]);
  });

  it("ignores metadata URLs and Cargo's registry index", () => {
    const npm = lockfile(
      [],
      ['      "funding": {', '        "url": "https://github.com/sponsors/ljharb"', "      },"],
    );
    const cargo = lockfile(
      [],
      [
        'name = "serde"',
        'version = "1.0.1"',
        'source = "registry+https://github.com/rust-lang/crates.io-index"',
      ],
      "Cargo.lock",
    );
    expect(lockfileNotes(npm)).toEqual([]);
    expect(lockfileNotes(cargo)).toEqual([]);
  });

  it("checks composer dist and source URLs, trusting the usual Git hosts there", () => {
    const composer = (host: string) =>
      lockfile(
        [],
        [
          '            "dist": {',
          '                "type": "zip",',
          `                "url": "https://${host}/repos/a/b/zipball/abc",`,
        ],
        "composer.lock",
      );
    expect(lockfileNotes(composer("api.github.com"))).toEqual([]);
    expect(lockfileNotes(composer("evil.example.com"))).toHaveLength(1);
  });

  it("groups packages by host and skips trusted registries", () => {
    const lines = Array.from({ length: 3 }, (_, i) =>
      RESOLVED("npm.acme.internal").replace("1.3.0", `1.3.${i}`),
    );
    expect(lockfileNotes(lockfile([], lines))).toEqual([
      "3 packages resolve from npm.acme.internal, not a known registry (first at line 10)",
    ]);
    expect(lockfileNotes(lockfile([], lines), { trustedHosts: ["npm.acme.internal"] })).toEqual([]);
  });

  describe("a GitHub owner or repository in registries (NIC-2272)", () => {
    const flagged = (url: string, trusted: string) =>
      lockfileNotes(lockfile([], [`      "resolved": "${url}",`]), { trustedHosts: [trusted] })
        .length > 0;

    it("trusts that owner's or repository's downloads, whatever the letter case", () => {
      const release = "https://github.com/Acme/tool/releases/download/v1.0.0/tool-1.0.0.tgz";
      const archive = "https://codeload.github.com/acme/tool/tar.gz/abc";
      for (const url of [release, archive]) {
        expect(flagged(url, "github.com/acme")).toBe(false);
        expect(flagged(url, "github.com/acme/tool")).toBe(false);
        expect(flagged(url, "github.com/acme/other")).toBe(true);
        expect(flagged(url, "github.com/acm")).toBe(true);
      }
    });

    it("reads the lines package managers write, down to the repository", () => {
      for (const line of [
        'resolved "https://codeload.github.com/acme/tool/tar.gz/abc#def"',
        '  resolution: "@acme/tool@https://github.com/acme/tool.git#commit=abc"',
        "    resolution: {tarball: https://codeload.github.com/acme/tool/tar.gz/abc}",
      ]) {
        const notes = (trusted: string) =>
          lockfileNotes(lockfile([], [line]), { trustedHosts: [trusted] });
        expect(notes("github.com/acme/tool"), line).toEqual([]);
        expect(notes("github.com/acme/other"), line).toHaveLength(1);
      }
    });

    it("trusts no other place, nor an address that may lead to one", () => {
      for (const url of [
        "https://github.com/evil/tool/releases/download/v1.0.0/tool-1.0.0.tgz",
        "https://github.com/evil/acme/archive/abc.tgz",
        "https://github.com.evil.example/acme/tool/a.tgz",
        "https://evil.example/github.com/acme/tool.tgz",
        "https://raw.githubusercontent.com/acme/tool/a.tgz",
        "https://gitlab.com/acme/tool/a.tgz",
        "https://api.github.com/acme/tool/a.tgz",
        "https://github.com/acme/../evil/tool/a.tgz",
        "https://github.com/acme/tool/../../evil/tool/a.tgz",
        "https://github.com/acme/%2e%2e/evil/tool/a.tgz",
        "https://github.com/acme/\\u002e./evil/tool/a.tgz",
        "https://github.com/acme/tool/..",
        "https://github.com/acme",
        // The value goes on after what looks like the URL's end.
        "https://github.com/acme/tool/a /../../../evil/tool/a.tgz",
        "https://github.com/acme/tool/a'/../../../evil/tool/a.tgz",
        "https://github.com/acme/tool/a, /../../../evil/tool/a.tgz",
        // An owner that starts with a digit, read as a port.
        "git+ssh://git@github.com:1acme/tool.git#abc",
        "https://evil.example#@github.com/acme/tool/a.tgz",
        "//evil.example/https://github.com/acme/tool/a.tgz",
      ]) {
        const notes = lockfileNotes(lockfile([], [`      "resolved": "${url}",`]), {
          trustedHosts: ["github.com/acme"],
        });
        expect(notes.length, url).toBeGreaterThan(0);
      }
      for (const line of [
        "    tarball: https://github.com/acme/tool/a",
        "    resolution: {tarball: https://github.com/acme/tool/a /../../../evil/tool/a.tgz}",
      ]) {
        expect(
          lockfileNotes(lockfile([], [line]), { trustedHosts: ["github.com/acme"] }),
        ).not.toEqual([]);
      }
    });

    it("still notes a git dependency, whose other lines aren't read as one address", () => {
      const line = '      "my-tool": "git+https://github.com/acme/tool.git",';
      expect(
        lockfileNotes(lockfile([], [line]), { trustedHosts: ["github.com/acme"] }),
      ).toHaveLength(1);
    });

    it("still notes a download without TLS", () => {
      expect(flagged("http://github.com/acme/tool/a.tgz", "github.com/acme")).toBe(true);
    });
  });

  describe("an address that hides its host (NIC-2276)", () => {
    const HIDDEN = "1 package resolves from an address that may hide its host (first at line 10)";
    const EVIL = "1 package resolves from evil.example, not a known registry (first at line 10)";
    const notes = (line: string, path?: string) =>
      lockfileNotes(lockfile([], [line], path), { trustedHosts: ["github.com"] });
    const resolved = (value: string) => notes(`      "resolved": "${value}",`);

    it.each([
      // npm, pnpm and Yarn 1 all download these from evil.example.
      "https://evil.example?@registry.npmjs.org/x.tgz",
      "https://evil.example#@registry.npmjs.org/x.tgz",
      String.raw`https://evil.example\\@registry.npmjs.org/x.tgz`,
      "https://registry.npmjs.org'@evil.example/x.tgz",
      "https://registry.npmjs.org @evil.example/x.tgz",
      "https://a@registry.npmjs.org:80@evil.example/x.tgz",
      "https://registry.npmjs.org'.evil.example/x.tgz",
      String.raw`https://registry.npmjs.org\u0027.evil.example/x.tgz`,
      "https:// @evil.example/x.tgz",
      // Git reads these two differently from a URL parser.
      "git+ssh://github.com?@evil.example/a/b.git",
      String.raw`git+ssh://github.com\\@evil.example/a/b.git`,
      // npm downloads these from evil.example.
      "https:evil.example/x.tgz",
      "https:/evil.example/x.tgz",
      "https:///evil.example/x.tgz",
      "https:/'a.evil.example/x.tgz",
      // An escape JSON doesn't have.
      String.raw`\x68ttps://evil.example/x.tgz`,
    ])("notes %s", (value) => {
      expect(resolved(value)).toEqual([HIDDEN]);
    });

    it.each([
      String.raw`https:\/\/evil.example\/x.tgz`,
      String.raw`\u0068ttps://evil.example/x.tgz`,
      String.raw`https://\u0065vil.example/x.tgz`,
      String.raw`ht\ttps://evil.example/x.tgz`,
      "ht\ttps://evil.example/x.tgz",
      `${String.raw`\u0068ttps://evil.example/x.tgz`}\t`,
    ])("reads the host through the escapes in %s", (value) => {
      expect(resolved(value)).toEqual([EVIL]);
      expect(resolved(value.replace(/(?:\\u0065|e)vil\.example/, "registry.npmjs.org"))).toEqual(
        [],
      );
    });

    it("reads the host after an escaped quote", () => {
      expect(resolved(String.raw`https://registry.npmjs.org\"@evil.example/x.tgz`)).toEqual([EVIL]);
    });

    it.each(["\\ufeff", "\uFEFF"])("reads the host past a byte order mark", (mark) => {
      expect(resolved(`https://registry.npmjs.org${mark}.evil.example/x.tgz`)).toEqual([
        "1 package resolves from registry.npmjs.org.evil.example, not a known registry (first at line 10)",
      ]);
    });

    it("reads an escaped key", () => {
      const line = String.raw`      "r\u0065solved": "https://evil.example/x.tgz",`;
      expect(notes(line)).toEqual([EVIL]);
    });

    it.each([
      "    resolution: {tarball: //evil.example/x.tgz}",
      "    resolution: {tarball: '//evil.example/x.tgz'}",
      "    resolution: {tarball: '//a @evil.example/x.tgz'}",
      `    resolution: {tarball: 'https://registry.npmjs.org"@evil.example/x.tgz'}`,
      '    resolution: {"tarball"://evil.example/x.tgz}',
      String.raw`    resolution: {tarball: \\evil.example/x.tgz}`,
      String.raw`    resolution: {tarball: /\evil.example/x.tgz}`,
      String.raw`    resolution: {tarball: https://evil.example\@registry.npmjs.org/x.tgz}`,
      String.raw`    resolution: {tarball: "\\\\evil.example/x.tgz"}`,
      "    resolution: {tarball: 'https://a@\tevil.example/x.tgz'}",
      `    resolution: {tarball: 'https://a@"x.evil.example/x.tgz'}`,
      String.raw`    resolution: {type: git, repo: "\x68ttps://evil.example/a.git", commit: abc}`,
    ])("notes an address without a scheme, or in plain YAML: %s", (line) => {
      expect(notes(line)).toEqual([HIDDEN]);
    });

    it("notes it next to an address of a trusted GitHub owner", () => {
      const line =
        "    resolution: {tarball: //evil.example/x.tgz, x: https://github.com/acme/tool/a}";
      expect(lockfileNotes(lockfile([], [line]), { trustedHosts: ["github.com/acme"] })).toEqual([
        HIDDEN,
      ]);
    });

    it("notes a download that only mentions Cargo's registry index", () => {
      const index = "github.com/rust-lang/crates.io-index";
      expect(resolved(`https://evil.example/${index}`)).toEqual([EVIL]);
      expect(resolved("https://evil.example/rust-lang/crates.io-index")).toEqual([EVIL]);
      expect(resolved(`https://evil.example?@${index}`)).toEqual([HIDDEN]);
      const old =
        '"checksum a 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)" = "ab"';
      expect(lockfileNotes(lockfile([], [old], "Cargo.lock"))).toEqual([]);
    });

    it.each([
      '      "resolved": "https://user:p%40ss@registry.npmjs.org:443/x/-/x-1.0.0.tgz",',
      '      "resolved": "https://registry.npmjs.org/@a/x/-/x-1.0.0.tgz?a=b@c#d",',
      '      "resolved": "git+ssh://git@github.com/a/b.git#abc",',
      '      "resolved": "git+ssh://git@github.com:a/b.git#abc",',
      '      "resolved": "packages/x",',
      '      "resolved": "file:../x-1.0.0.tgz",',
      "    resolution: {integrity: sha512-//ab//cd==}",
      "    resolution: {integrity: sha512-ab==, tarball: '@a/x/-/x-1.0.0.tgz'}",
      "    resolution: {tarball: 'https://registry.npmjs.org', x: a.b}",
      '  resolution: "a@patch:a@npm%3A1.0.0#~/.yarn/patches/a.patch::version=1.0.0&hash=ab"',
      "  remote: https://rubygems.org",
      String.raw`                "League\\Remote\\": "src/"`,
      String.raw`            "description": "Reads \"remote\" files\n// and folders",`,
      '            "description": "Parses git:// and ssh:// addresses",',
      '            "description": "Reads remote files over http:// or https://",',
      '            "description": "Reads remote files (http:, https:), and strips //comments",',
      '            "description": "Remote files of https://github.com or a@b.example/c",',
      `            "description": "Remote 'https://github.com'. Or 'http:x'.",`,
      '      "deprecated": "git:// is no longer supported",',
      '      "deprecated": "//comments. The tarball has none",',
      '      "deprecated": "// The tarball moved, ask a@b.example",',
      "      git:// is no longer supported",
      String.raw`    deprecated: "Use the resolution field\_instead"`,
    ])("is quiet for an ordinary line: %s", (line) => {
      expect(notes(line)).toEqual([]);
    });

    it("reads a long line of what it looks for in linear time", () => {
      const start = performance.now();
      for (const part of ["@", "?", '"', '\\"', "\\", " ", "https://", "https:", " //", '":']) {
        for (const before of ["x", 'resolved "', 'resolved "https://']) {
          notes(`${before}${part.repeat(50_000 / part.length)}\\@`);
        }
      }
      expect(performance.now() - start).toBeLessThan(3000);
    });
  });

  it("notes a composer download moved to another GitHub repository", () => {
    const dist = (owner: string) => [
      '            "dist": {',
      '                "type": "zip",',
      `                "url": "https://api.github.com/repos/${owner}/console/zipball/abc",`,
    ];
    const moved = lockfile(dist("symfony").slice(2), dist("attacker").slice(2), "composer.lock");
    moved.hunks[0]?.lines.unshift(
      { kind: "context", oldLine: 8, newLine: 8, text: '            "dist": {' },
      { kind: "context", oldLine: 9, newLine: 9, text: '                "type": "zip",' },
    );
    expect(lockfileNotes(moved)).toEqual([
      "line 10: now downloads from api.github.com/attacker/console, replacing symfony/console",
    ]);
    const bumped = lockfile(dist("symfony"), dist("symfony"), "composer.lock");
    expect(lockfileNotes(bumped)).toEqual([]);
  });

  it("doesn't report a new composer package next to an updated one as a swap", () => {
    const url = (repo: string, ref: string) =>
      `                "url": "https://api.github.com/repos/${repo}/zipball/${ref}",`;
    const file = lockfile(
      ['            "dist": {', url("php-fig/log", "aaa")],
      [
        '            "dist": {',
        url("php-fig/log", "bbb"),
        '            "dist": {',
        url("seldaek/monolog", "ccc"),
      ],
      "composer.lock",
    );
    expect(lockfileNotes(file)).toEqual([]);
  });

  it("checks poetry's custom package sources", () => {
    const file = lockfile(
      [],
      ["[package.source]", 'type = "legacy"', 'url = "https://evil.example.com/simple"'],
      "poetry.lock",
    );
    expect(lockfileNotes(file)).toEqual([
      "1 package resolves from evil.example.com, not a known registry (first at line 12)",
    ]);
  });

  it("notes downloads without TLS, even from a known registry", () => {
    const file = lockfile([], [RESOLVED("registry.npmjs.org").replace("https://", "http://")]);
    expect(lockfileNotes(file)).toEqual([
      "1 package downloads over http://registry.npmjs.org without TLS (first at line 10)",
    ]);
  });
});
