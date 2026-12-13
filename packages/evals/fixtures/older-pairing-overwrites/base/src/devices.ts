import type { Db, Device } from "./db.js";

export class NotFoundError extends Error {}

export async function getDevice(db: Db, id: string): Promise<Device> {
  const device = await db.devices.find(id);
  if (device === undefined) throw new NotFoundError(id);
  return device;
}
