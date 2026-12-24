import type { Express } from "express";
import { db } from "./db.js";
import { getDocument } from "./documents.js";

export function documentRoutes(app: Express): void {
  app.get("/documents/:id", (req, res) => getDocument(db, req, res));
}
