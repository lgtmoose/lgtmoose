import type { Db, TeamSettings } from "./db.js";

export class NotFoundError extends Error {}

export async function getSettings(db: Db, teamId: string): Promise<TeamSettings> {
  const settings = await db.settings.find(teamId);
  if (settings === undefined) throw new NotFoundError(teamId);
  return settings;
}
