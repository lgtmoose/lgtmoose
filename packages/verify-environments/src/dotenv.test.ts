import { describe, expect, it } from "vitest";
import { DotEnvError, parseDotEnv } from "./dotenv.js";

/** A value no error may contain. */
const SECRETS = ["hunter2-db-password"];

describe("parseDotEnv", () => {
  it("reads quotes, escapes, export and comments", () => {
    expect(
      parseDotEnv(
        '\uFEFF# c\n\nA=1 # note\nexport B="x\\ny \\"q\\""\nC=\'a#b \\n\'\r\nD = spaced \nE=a#b\n',
      ),
    ).toEqual({ A: "1", B: 'x\ny "q"', C: "a#b \\n", D: "spaced", E: "a#b" });
  });

  it("keeps the backslash of an escape it doesn't know, in double quotes", () => {
    expect(
      parseDotEnv('A="ab\\c"\nB="C:\\Users\\me"\nC="1\\n2\\t3\\r4\\"5\\\\6"\nD="end\\\\"\n'),
    ).toEqual({ A: "ab\\c", B: "C:\\Users\\me", C: '1\n2\t3\r4"5\\6', D: "end\\" });
  });

  it("reads a value that's only a comment as empty", () => {
    expect(
      parseDotEnv("OPTIONAL_TOKEN= # fill in later\nB = # note\nC=#not-a-comment\nD=\t# tab\n"),
    ).toEqual({ OPTIONAL_TOKEN: "", B: "", C: "#not-a-comment", D: "" });
  });

  it("drops a byte order mark before the first name", () => {
    expect(parseDotEnv("\uFEFFA=1\nB=2\n")).toEqual({ A: "1", B: "2" });
  });

  it("throws a DotEnvError naming the line only", () => {
    expect(() => parseDotEnv(`X=1\nno equals ${SECRETS[0]}`)).toThrow(
      new DotEnvError("line 2 isn't NAME=value."),
    );
  });
});
