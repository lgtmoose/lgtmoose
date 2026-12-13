import type { Db, Device } from "./db.js";
import type { Gateway } from "./gateway.js";

export class NotFoundError extends Error {}

export async function getDevice(db: Db, id: string): Promise<Device> {
  const device = await db.devices.find(id);
  if (device === undefined) throw new NotFoundError(id);
  return device;
}

/** Called by the "Pair" button, which people press again when a pairing seems slow. */
export async function pairDevice(db: Db, gateway: Gateway, id: string): Promise<void> {
  const device = await getDevice(db, id);
  const { secret } = await gateway.pair(device.address);
  await db.devices.update(id, { secret, pairedAt: new Date() });
}
