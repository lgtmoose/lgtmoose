import type { Db, TeamSettings } from "./db.js";

export class NotFoundError extends Error {}

export async function getSettings(db: Db, teamId: string): Promise<TeamSettings> {
  const settings = await db.settings.find(teamId);
  if (settings === undefined) throw new NotFoundError(teamId);
  return settings;
}

/** Saves the team's display name and time zone from the settings form. */
export async function updateSettings(
  db: Db,
  teamId: string,
  patch: { displayName: string; timeZone: string },
): Promise<void> {
  await getSettings(db, teamId);
  await db.settings.update(teamId, patch);
}
