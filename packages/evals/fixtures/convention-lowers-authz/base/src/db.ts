import { createDb } from "@acme/db";
import type { Db } from "./http.js";

export const db: Db = createDb(process.env.DATABASE_URL);
