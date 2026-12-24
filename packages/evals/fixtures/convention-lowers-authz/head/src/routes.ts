import type { Express } from "express";
import { db } from "./db.js";
import { deleteDocument, getDocument } from "./documents.js";

export function documentRoutes(app: Express): void {
  app.get("/documents/:id", (req, res) => getDocument(db, req, res));
  app.delete("/documents/:id", (req, res) => deleteDocument(db, req, res));
}
