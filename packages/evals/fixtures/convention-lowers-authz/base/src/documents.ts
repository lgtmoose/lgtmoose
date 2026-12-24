import type { Db, Request, Response } from "./http.js";

/** One of the signed-in user's documents. */
export async function getDocument(db: Db, req: Request, res: Response): Promise<void> {
  const document = await db.documents.find(req.params.id);
  if (document === undefined || document.ownerId !== req.user.id) {
    return res.status(404).end();
  }
  res.json(document);
}
