export interface Gateway {
  /**
   * Pairs the device and returns its new secret. Takes up to 30 seconds. Pairing again replaces
   * the secret: the device accepts only the secret from the pairing it started last.
   */
  pair(address: string): Promise<{ secret: string }>;
}
