import type { Middleware } from "./router.js";

/** Rejects a POST whose body isn't declared as JSON, before any route parses it. */
export const requireJson: Middleware = (req, next) => {
  if (req.method !== "POST") return next(req);
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    return { status: 415, body: { error: "send the body as application/json" } };
  }
  return next(req);
};
