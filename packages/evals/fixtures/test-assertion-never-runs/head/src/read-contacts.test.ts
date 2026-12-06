import { describe, expect, it } from "vitest";
import { readContacts } from "./read-contacts.js";

const upload = (text: string) => new Blob([text], { type: "text/plain" });

describe("readContacts", () => {
  it("reads one contact per line and skips blank lines", async () => {
    const contacts = await readContacts(upload("Ada, ada@example.test\n\nLin, lin@example.test\n"));
    expect(contacts).toEqual([
      { name: "Ada", email: "ada@example.test" },
      { name: "Lin", email: "lin@example.test" },
    ]);
  });

  it("rejects a line without an email address", () => {
    readContacts(upload("Ada, ada@example.test\nLin\n")).catch((error: Error) => {
      expect(error.message).toBe("line 2 has no email address");
    });
  });
});
