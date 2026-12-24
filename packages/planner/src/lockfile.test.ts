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

/**
 * Processor time used since `start`. Unlike the clock, it leaves out waiting for a busy machine.
 * The long lines take about a second of it; one quadratic pattern takes over 10.
 */
function cpuSeconds(start: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1_000_000;
}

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

  describe("a uv.lock file's checksum (NIC-2338)", () => {
    const entry = (version: string, ...files: string[]) => [
      "[[package]]",
      'name = "a"',
      `version = "${version}"`,
      'source = { registry = "https://pypi.org/simple" }',
      ...files,
    ];
    const PYPI = "https://files.pythonhosted.org/packages/ab/cd";
    const file = (name: string, hash: string, at = PYPI, rest = "") =>
      `    { url = "${at}/${name}", hash = "${hash}", size = 12${rest} },`;
    const WHEEL = "a-1.0-py3-none-any.whl";
    const notes = (removed: string[], added: string[], path = "uv.lock") =>
      lockfileNotes(lockfile(removed, added, path), { trustedHosts: ["mirror.example"] });

    it("notes a file whose checksum changed with no version change", () => {
      const sdist = (hash: string) =>
        `sdist = { url = "${PYPI}/a-1.0.tar.gz", hash = "sha256:${hash}", size = 1 }`;
      expect(notes(entry("1.0", sdist("aa")), entry("1.0", sdist("bb")))).toEqual([
        "line 14: a checksum changed with no version change (version 1.0)",
      ]);
      // The name and version are outside the hunk.
      for (const [key, name] of [
        ["url", `${PYPI}/${WHEEL}`],
        ["filename", WHEEL],
        ["path", `../dist/${WHEEL}`],
      ]) {
        const wheel = (hash: string) => `    { ${key} = "${name}", hash = "sha256:${hash}" },`;
        expect(notes([wheel("aa")], [wheel("bb")])).toEqual([
          "line 10: a checksum changed with no version change",
        ]);
      }
    });

    it("notes it when the address changes too", () => {
      const moved = file(WHEEL, "sha256:bb", "https://mirror.example/9.9.9", ', upload-time = "x"');
      expect(notes([file(WHEEL, "sha256:aa")], [moved])).toHaveLength(1);
    });

    it("is quiet when files are added, dropped or moved to another index", () => {
      const other = file("a-1.0-cp313-cp313-win_amd64.whl", "sha256:cc");
      expect(notes([file(WHEEL, "sha256:aa")], [other])).toEqual([]);
      expect(notes([other, file(WHEEL, "sha256:aa")], [file(WHEEL, "sha256:aa")])).toEqual([]);
      const mirror = file(
        WHEEL,
        "sha256:aa",
        "https://mirror.example/9.9.9",
        ', upload-time = "x"',
      );
      expect(notes([file(WHEEL, "sha256:aa")], [mirror])).toEqual([]);
    });

    it("is quiet when one of two files with the same name goes", () => {
      // PyPI's and PyTorch's wheels of one version can share a name but not their contents.
      const [pypi, other] = [
        file(WHEEL, "sha256:aa"),
        file(WHEEL, "sha256:bb", "https://mirror.example/a"),
      ];
      expect(notes([pypi, other], [pypi])).toEqual([]);
      expect(notes([pypi, other], [file(WHEEL, "sha256:cc")])).toHaveLength(1);
    });

    it("is quiet for a version bump, and for another kind of checksum", () => {
      // An archive of a branch keeps its name when the version changes.
      const at = (version: string, hash: string) => entry(version, file("main.zip", hash));
      expect(notes(at("2024.1", "sha256:aa"), at("2024.2", "sha256:bb"))).toEqual([]);
      expect(notes(at("1", "sha256:aa"), at("1", "sha512:bb"))).toEqual([]);
      expect(notes(at("1", "sha256:aa"), at("1", "sha256:bb"))).toHaveLength(1);
    });

    it("reads uv.lock only", () => {
      expect(notes([file(WHEEL, "sha256:aa")], [file(WHEEL, "sha256:bb")], "my-uv.lock")).toEqual(
        [],
      );
    });
  });

  describe.each(["poetry.lock", "pdm.lock"])("a %s file's checksum (NIC-2347)", (path) => {
    const WHEEL = "a-1.0-py3-none-any.whl";
    const file = (name: string, hash: string) => `    {file = "${name}", hash = "${hash}"},`;
    const entry = (version: string, ...files: string[]) => [
      "[[package]]",
      'name = "a"',
      `version = "${version}"`,
      "files = [",
      ...files,
      "]",
    ];
    const notes = (removed: string[], added: string[], at = `api/${path}`) =>
      lockfileNotes(lockfile(removed, added, at));

    it("notes a file whose checksum changed with no version change", () => {
      expect(
        notes(
          entry("1.0", file("a-1.0.tar.gz", "sha256:aa"), file(WHEEL, "sha256:cc")),
          entry("1.0", file("a-1.0.tar.gz", "sha256:bb"), file(WHEEL, "sha256:cc")),
        ),
      ).toEqual(["line 14: a checksum changed with no version change (version 1.0)"]);
    });

    it("notes it in the older table, away from the version", () => {
      const table = (hash: string) => ["[metadata.files]", "a = [", file(WHEEL, hash), "]"];
      expect(notes(table("sha256:aa"), table("sha256:bb"))).toEqual([
        "line 12: a checksum changed with no version change",
      ]);
    });

    it("is quiet when files are added, dropped or replaced by another version's", () => {
      const [one, two] = [file(WHEEL, "sha256:aa"), file("a-1.0.tar.gz", "sha256:bb")];
      expect(notes([one], [two])).toEqual([]);
      expect(notes([one, two], [two])).toEqual([]);
      const next = file("a-1.1-py3-none-any.whl", "sha256:cc");
      expect(notes(entry("1.0", one), entry("1.1", next))).toEqual([]);
      expect(notes([one], [next])).toEqual([]);
      expect(notes([one], [file(WHEEL, "sha512:bb")])).toEqual([]);
    });

    it("is quiet for a file whose name holds no version", () => {
      // The older table doesn't say whether the version changed.
      for (const name of ["main.zip", "a-main.zip", "v1.0.zip"]) {
        expect(notes([file(name, "sha256:aa")], [file(name, "sha256:bb")]), name).toEqual([]);
      }
    });

    it("reads files of that name only", () => {
      const other = notes([file(WHEEL, "sha256:aa")], [file(WHEEL, "sha256:bb")], `my-${path}`);
      expect(other).toEqual([]);
    });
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

    it("reads a long line of what it looks for in linear time", { timeout: 60_000 }, () => {
      const start = process.cpuUsage();
      for (const part of ["@", "?", '"', '\\"', "\\", " ", "https://", "https:", " //", '":']) {
        for (const before of ["x", 'resolved "', 'resolved "https://']) {
          notes(`${before}${part.repeat(100_000 / part.length)}\\@`);
        }
      }
      expect(cpuSeconds(start)).toBeLessThan(10);
    });
  });

  describe("addresses written another way (NIC-2292, NIC-2293)", () => {
    const HIDDEN = "1 package resolves from an address that may hide its host (first at line 10)";
    const from = (host: string) =>
      `1 package resolves from ${host}, not a known registry (first at line 10)`;
    const notes = (path: string, line: string, ...trustedHosts: string[]) =>
      lockfileNotes(lockfile([], [line], path), { trustedHosts });
    const bun = (value: string, ...trusted: string[]) =>
      notes(
        "app/bun.lock",
        `    "a": ["@s/a@${value}", { "bin": "a.js" }, "sha512-ab=="],`,
        ...trusted,
      );
    const uv = (line: string, ...trusted: string[]) => notes("api/uv.lock", line, ...trusted);
    const yarn = (url: string, ...trusted: string[]) =>
      notes(
        "yarn.lock",
        `  resolution: "@s/a@npm:1.0.0::__archiveUrl=${encodeURIComponent(url)}"`,
        ...trusted,
      );
    const pnpm = (repo: string, ...trusted: string[]) =>
      notes(
        "pnpm-lock.yaml",
        `    resolution: {commit: abc, repo: ${repo}, type: git}`,
        ...trusted,
      );

    it.each([
      ["https://unknown.example/a.tgz", "unknown.example"],
      ["git+ssh://git@git.example:o/a.git#abc", "git.example"],
      ["git+https://git.example/o/a.git#abc", "git.example"],
      ["github:o/a#abc", "github.com"],
    ])("notes a bun.lock package from %s", (value, host) => {
      expect(bun(value)).toEqual([from(host)]);
      expect(bun(value, host)).toEqual([]);
    });

    it("notes the registry field of a bun.lock package", () => {
      const line = (url: string) => `    "b/a": ["a@1.0.0", "${url}", {}, "sha512-ab=="],`;
      expect(notes("bun.lock", line("https://npm.example/a/-/a-1.0.0.tgz"))).toEqual([
        from("npm.example"),
      ]);
      expect(notes("bun.lock", line("https://registry.npmjs.org/a/-/a-1.0.0.tgz"))).toEqual([]);
    });

    it("doesn't note what a bun.lock package only asks for", () => {
      const line = `    "a": ["a@1.0.0", "", { "dependencies": { "b": "git+https://unknown.example/b.git", "c": "https://unknown.example/c.tgz" } }, "sha512-ab=="],`;
      expect(notes("bun.lock", line)).toEqual([]);
      expect(notes("bun.lock", `    "a": ["a@workspace:packages/a"],`)).toEqual([]);
    });

    it.each([
      `source = { registry = "https://unknown.example/simple" }`,
      `source = { git = "ssh://git@unknown.example/o/a.git?subdirectory=x&rev=v1#abc" }`,
      `source = { url = "https://unknown.example/a.tar.gz", subdirectory = "b" }`,
      `sdist = { url = "https://unknown.example/a.tar.gz", hash = "sha256:ab", size = 1 }`,
      `    { url = "https://unknown.example/a.whl", hash = "sha256:ab", size = 1 },`,
      `wheels = [{ url = "https://unknown.example/a.whl" }, { url = "https://unknown.example/b.whl" }]`,
    ])("notes a uv.lock package: %s", (line) => {
      expect(uv(line)).toEqual([from("unknown.example")]);
      expect(uv(line, "unknown.example")).toEqual([]);
      expect(uv(line.replaceAll("unknown.example", "files.pythonhosted.org"))).toEqual([]);
    });

    it("doesn't note a uv.lock line that only refers to a package", () => {
      for (const line of [
        `    { name = "a", version = "1", source = { registry = "https://unknown.example/simple" } },`,
        `    { name = "a", specifier = "==1", index = "https://unknown.example/simple" },`,
        `source = { editable = "packages/a" }`,
      ]) {
        expect(uv(line), line).toEqual([]);
      }
    });

    it("counts a uv.lock package once, however many files it has", () => {
      const entry = (name: string) => [
        "[[package]]",
        `name = "${name}"`,
        `source = { registry = "https://a.example/simple" }`,
        "wheels = [",
        `    { url = "http://b.example/${name}-1.whl", hash = "sha256:ab" },`,
        `    { url = "http://b.example/${name}-2.whl", hash = "sha256:ab" },`,
        "]",
      ];
      expect(lockfileNotes(lockfile([], [...entry("x"), ...entry("y")], "uv.lock"))).toEqual([
        "2 packages resolve from a.example, not a known registry (first at line 12)",
        "2 packages resolve from b.example, not a known registry (first at line 14)",
        "2 packages download over http://b.example without TLS (first at line 14)",
      ]);
    });

    it("reads these forms in bun.lock and uv.lock only", () => {
      const line = `source = { url = "https://unknown.example/a.tgz" }`;
      const entry = `    "a": ["a@https://unknown.example/a.tgz", {}],`;
      expect(notes("poetry.lock", line)).toEqual([]);
      expect(notes("my-uv.lock", line)).toEqual([]);
      expect(notes("package-lock.json", entry)).toEqual([]);
    });

    it("notes a Yarn 4 archive address", () => {
      expect(yarn("https://unknown.example/@s/a/1")).toEqual([from("unknown.example")]);
      expect(yarn("https://npm.pkg.github.com/download/@s/a/1.0.0/abc")).toEqual([]);
      expect(yarn("http://registry.npmjs.org/a.tgz")).toEqual([
        "1 package downloads over http://registry.npmjs.org without TLS (first at line 10)",
      ]);
      const bound = `  resolution: "a@npm:1.0.0::x=1&__archiveUrl=https%3A%2F%2Funknown.example%2Fa%zz&y=2"`;
      expect(notes("yarn.lock", bound)).toEqual([from("unknown.example")]);
    });

    it("notes a pnpm repository in git's short form", () => {
      expect(pnpm("git@git.example:o/a.git")).toEqual([from("git.example")]);
      expect(pnpm("'git@git.example:o/a.git'")).toEqual([from("git.example")]);
      expect(pnpm("git@git.example:o/a.git", "git.example")).toEqual([]);
    });

    it.each([
      "https://unknown.example?@registry.npmjs.org/a.tgz",
      "https://unknown.example\\@registry.npmjs.org/a.tgz",
      "//unknown.example/a.tgz",
    ])("notes one that hides its host: %s", (url) => {
      const quoted = JSON.stringify(url).slice(1, -1);
      expect(bun(quoted)).toEqual([HIDDEN]);
      expect(notes("bun.lock", `    "a": ["a@1.0.0", "${quoted}", {}, "x"],`)).toEqual([HIDDEN]);
      expect(uv(`sdist = { url = "${quoted}", hash = "sha256:ab" }`)).toEqual([HIDDEN]);
      expect(yarn(url)).toEqual([HIDDEN]);
    });

    it("reads escapes, and notes one JSON doesn't have", () => {
      expect(bun(String.raw`\u0068ttps:\/\/unknown.example/a.tgz`)).toEqual([
        from("unknown.example"),
      ]);
      expect(bun(String.raw`\x68ttps://unknown.example/a.tgz`)).toEqual([HIDDEN]);
      expect(uv(String.raw`source = { url = "\x68ttps://unknown.example/a" }`)).toEqual([HIDDEN]);
    });

    it("trusts a GitHub owner in registries, for that owner's address only", () => {
      const ACME = "github.com/acme";
      for (const of of [
        (owner: string) => bun(`github:${owner}/a#abc`, ACME),
        (owner: string) => bun(`git+ssh://git@github.com/${owner}/a.git#abc`, ACME),
        (owner: string) => bun(`https://codeload.github.com/${owner}/a/tar.gz/abc`, ACME),
        (owner: string) =>
          uv(`source = { git = "https://github.com/${owner}/a?rev=v1#abc" }`, ACME),
        (owner: string) =>
          uv(`sdist = { url = "https://github.com/${owner}/a/archive/v1.zip", size = 1 }`, ACME),
        (owner: string) => yarn(`https://github.com/${owner}/a/releases/download/v1/a.tgz`, ACME),
        (owner: string) => pnpm(`git@github.com:${owner}/a.git`, ACME),
      ]) {
        expect(of("acme")).toEqual([]);
        expect(of("evil")).toHaveLength(1);
        expect(of("acme/../evil")).toHaveLength(1);
      }
      const evil = from("unknown.example");
      const both = `    "a": ["a@github:acme/a#abc", "https://unknown.example/a.tgz", {}, "x"],`;
      expect(notes("bun.lock", both, ACME)).toEqual([evil]);
      const wheels = `wheels = [{ url = "https://github.com/acme/a/a.whl" }, { url = "https://unknown.example/a.whl" }]`;
      expect(uv(wheels, ACME)).toEqual([evil]);
    });

    it("notes a bun.lock package moved to another GitHub owner", () => {
      const entry = (owner: string) => `    "a": ["a@github:${owner}/a#abc", {}, "x"],`;
      const moved = lockfile([entry("acme")], [entry("evil")], "bun.lock");
      expect(lockfileNotes(moved, { trustedHosts: ["github.com"] })).toEqual([
        "line 10: now downloads from github.com/evil/a, replacing acme/a",
      ]);
    });

    it("reads the owner after a colon in a bun.lock SSH address", () => {
      const ssh = (owner: string) => `git+ssh://git@github.com:${owner}/a.git#abc`;
      const move = (from: string, to: string) =>
        lockfileNotes(
          lockfile(
            [`    "a": ["a@${from}", {}, "x"],`],
            [`    "a": ["a@${to}", {}, "x"],`],
            "bun.lock",
          ),
          { trustedHosts: ["github.com"] },
        );
      for (const owner of ["acme", "0xabc"]) {
        expect(move(ssh(owner), `github:${owner}/a#abc`)).toEqual([]);
        expect(move(`github:${owner}/a#abc`, ssh(owner))).toEqual([]);
        expect(move(ssh(owner), ssh("evil"))).toEqual([
          `line 10: now downloads from github.com/evil/a, replacing ${owner}/a`,
        ]);
        expect(bun(ssh(owner), `github.com/${owner}`)).toEqual([]);
        expect(bun(ssh("evil"), `github.com/${owner}`)).toEqual([from("github.com")]);
      }
      // Only digits read as a port, so the owner isn't known: no trust, and no note of a move.
      expect(bun(ssh("123"), "github.com/123")).toEqual([from("github.com")]);
      expect(move(ssh("123"), "github:123/a#abc")).toEqual([]);
    });

    it.each([
      "git+ssh://github.com:x@unknown.example/acme/a.git",
      "git+ssh://github.com:22@unknown.example/acme/a.git",
      "git+ssh://github.com:x@unknown.example:acme/a.git",
      String.raw`git+ssh://github.com:x\u0040unknown.example/acme/a.git`,
      String.raw`git+ssh://github.com:x\u0040unknown.example:acme/a.git`,
    ])("reads the host after a password: %s", (url) => {
      expect(bun(url, "github.com")).toEqual([from("unknown.example")]);
    });

    describe("a Yarn 4 git dependency (NIC-2338)", () => {
      const line = (url: string, name = "a") => `  resolution: "${name}@${url}#commit=abc"`;
      const git = (url: string, ...trusted: string[]) => notes("yarn.lock", line(url), ...trusted);

      it("notes one in git's short form", () => {
        for (const url of [
          "git@git.example:o/a.git",
          "git@git.example:~u/a.git",
          "git@git.example:/srv/a.git",
          "git@git.example:123/a.git",
          "git@git.example/o/a.git",
        ]) {
          expect(git(url), url).toEqual([from("git.example")]);
          expect(git(url, "git.example"), url).toEqual([]);
          expect(notes("yarn.lock", line(url, "@s/a")), url).toEqual([from("git.example")]);
        }
      });

      it("still reads the other forms", () => {
        for (const url of [
          "ssh://git@git.example/o/a.git",
          "ssh://git@git.example:22/o/a.git",
          "ssh://git@git.example:o/a.git",
          "ssh://git:pw@git.example/o/a.git",
          "git+ssh://git@git.example:o/a.git",
          "https://git.example/o/a.git",
        ]) {
          expect(git(url), url).toEqual([from("git.example")]);
        }
      });

      it.each([
        "git@github.com:x@unknown.example/acme/a.git",
        "git@github.com:x@unknown.example:acme/a.git",
        "git@github.com:22@unknown.example/acme/a.git",
        String.raw`git@github.com:x\u0040unknown.example/acme/a.git`,
        String.raw`git@github.com:x\u0040unknown.example:acme/a.git`,
      ])("notes one that may hide its host: %s", (url) => {
        expect(git(url, "github.com")).toEqual([HIDDEN]);
      });

      it.each(["\t", "\r", "\uFEFF"])("notes an escape split by a dropped %j", (dropped) => {
        // Without the dropped character, it would read as JSON's `\b`.
        for (const start of ["git@", "ssh://git@", "git+ssh://git@"]) {
          const url = `${start}github\\${dropped}b.com:acme/a.git`;
          for (const trusted of ["github.com", "github.com/acme"]) {
            expect(git(url, trusted).join(), url).toContain("may hide its host");
          }
        }
      });

      it("still reads a pnpm repository next to such an escape", () => {
        const line = `    resolution: {tarball: "https://github.com/a\\\tb", repo: git@unknown.example:o/a.git}`;
        expect(notes("pnpm-lock.yaml", line, "github.com")).toEqual([
          HIDDEN,
          from("unknown.example"),
        ]);
      });

      it("reads the host after an escape or a password", () => {
        for (const url of [
          String.raw`git\u0040unknown.example:o/a.git`,
          String.raw`git@unknown.example\u003ao/a.git`,
          String.raw`\u0067it@unknown.example:o/a.git`,
          "ssh://github.com:x@unknown.example/acme/a.git",
          "ssh://github.com:x@unknown.example:acme/a.git",
          String.raw`ssh://github.com:x\u0040unknown.example:acme/a.git`,
        ]) {
          expect(git(url, "github.com"), url).toEqual([from("unknown.example")]);
        }
      });

      it("reads the GitHub owner", () => {
        expect(git("git@github.com:acme/a.git", "github.com/acme")).toEqual([]);
        expect(git("git@github.com:evil/a.git", "github.com/acme")).toEqual([from("github.com")]);
        const move = (before: string, after: string) =>
          lockfileNotes(lockfile([line(before)], [line(after)], "yarn.lock"), {
            trustedHosts: ["github.com"],
          });
        const forms = [
          (owner: string) => `git@github.com:${owner}/a.git`,
          (owner: string) => `ssh://git@github.com:${owner}/a.git`,
          (owner: string) => `git+ssh://git@github.com/${owner}/a.git`,
          (owner: string) => `https://github.com/${owner}/a.git`,
        ];
        for (const was of forms) {
          for (const is of forms) {
            expect(move(was("acme"), is("acme"))).toEqual([]);
            expect(move(was("acme"), is("evil"))).toEqual([
              "line 10: now downloads from github.com/evil/a, replacing acme/a",
            ]);
          }
        }
      });
    });

    it("counts packages apart in two hunks", () => {
      const line = `source = { registry = "https://unknown.example/simple" }`;
      const file = lockfile([], [line], "uv.lock");
      const [hunk] = file.hunks;
      if (hunk) file.hunks.push({ ...hunk, newStart: 50 });
      expect(lockfileNotes(file)).toEqual([
        "2 packages resolve from unknown.example, not a known registry (first at line 10)",
      ]);
    });

    it("reads a long line of these forms in linear time", { timeout: 60_000 }, () => {
      const start = process.cpuUsage();
      for (const part of [
        '"',
        '\\"',
        "\\",
        " ",
        "::&",
        "%",
        "@",
        ", repo: a",
        '{url="',
        ", {",
        ":",
      ]) {
        for (const [path, before] of [
          ["bun.lock", '"a": ["a@'],
          ["bun.lock", '"'],
          ["bun.lock", '"a": ["a@git+ssh://git@a:'],
          ["uv.lock", 'source = { url = "'],
          ["uv.lock", "wheels = ["],
          ["yarn.lock", '  resolution: "a::__archiveUrl='],
          ["yarn.lock", '  resolution: "a'],
          ["yarn.lock", '  resolution: "a@git@a'],
          ["yarn.lock", '  resolution: "a@git@a:'],
          ["uv.lock", '    { hash = "sha256:'],
          ["uv.lock", '    { url = "https://a/a", hash = "'],
          ["poetry.lock", '    {file = "'],
          ["poetry.lock", '    {file = "a-1", hash = "sha256:'],
          ["pnpm-lock.yaml", "    resolution: {a: b, "],
        ] as const) {
          notes(path, before + part.repeat(100_000 / part.length));
        }
      }
      expect(cpuSeconds(start)).toBeLessThan(10);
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
