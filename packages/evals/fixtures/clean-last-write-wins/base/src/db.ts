export interface TeamSettings {
  teamId: string;
  displayName: string;
  timeZone: string;
}

export interface Db {
  settings: {
    find(teamId: string): Promise<TeamSettings | undefined>;
    update(teamId: string, patch: Partial<TeamSettings>): Promise<void>;
  };
}
