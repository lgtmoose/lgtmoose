import type { Contact } from "./contact.js";

/**
 * Reads an uploaded list with one contact per line, as `name, email`. Blank lines are skipped.
 * Rejects with the line number of the first line that has no email address.
 */
export async function readContacts(file: Blob): Promise<Contact[]> {
  const text = await file.text();
  const contacts: Contact[] = [];
  text.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (line === "") return;
    const [name = "", email = ""] = line.split(",").map((cell) => cell.trim());
    if (!email.includes("@")) throw new Error(`line ${index + 1} has no email address`);
    contacts.push({ name, email });
  });
  return contacts;
}
