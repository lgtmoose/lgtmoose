import { archiveNote, createNote, listNotes } from "./notes.js";
import { requireJson } from "./require-json.js";
import { Router } from "./router.js";

function parseBody(body: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function buildApp(): Router {
  const router = new Router();
  router.use(requireJson);
  router.add("GET", "/notes", () => ({ status: 200, body: listNotes() }));
  router.add("POST", "/notes", (req) => {
    const title = parseBody(req.body)?.title;
    if (typeof title !== "string" || title.trim() === "") {
      return { status: 400, body: { error: "title is required" } };
    }
    return { status: 201, body: createNote(title.trim()) };
  });
  router.add("POST", "/notes/archive", (req) => {
    const id = parseBody(req.body)?.id;
    if (typeof id !== "number") return { status: 400, body: { error: "id is required" } };
    const note = archiveNote(id);
    return note === undefined ? { status: 404, body: { error: "no such note" } } : { status: 200, body: note };
  });
  return router;
}
