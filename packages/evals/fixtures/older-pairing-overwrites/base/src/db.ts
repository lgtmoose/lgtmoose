export interface Device {
  id: string;
  address: string;
  secret?: string;
  pairedAt?: Date;
  /** Bumped each time a pairing starts. */
  pairingVersion: number;
}

export interface Db {
  devices: {
    find(id: string): Promise<Device | undefined>;
    update(id: string, patch: Partial<Device>): Promise<void>;
    /** Applies the patch only while the stored fields still equal `expected`; false otherwise. */
    updateIf(id: string, expected: Partial<Device>, patch: Partial<Device>): Promise<boolean>;
  };
}
