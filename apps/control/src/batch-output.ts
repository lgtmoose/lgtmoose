/** A batch's stored output, with when it was written (`ArtifactStore.getTagged`). */
export interface StoredOutput {
  text: string;
  modifiedAt?: number;
}

/**
 * The batch's output, when the attempt that holds this lease wrote it (NIC-2468). Every attempt
 * writes the same object, so one that failed without writing leaves an earlier attempt's there.
 * A batch's attempts run one after the other, each on a lease of its own: an output from before
 * the lease was taken is another attempt's. So is one that can't be told: the lease isn't this
 * attempt's any more, such as on a retry after it was given back, or the write time is missing.
 * A string is the attempt's own already (docker compose reads it from the container).
 */
export function ownOutput(
  output: string | StoredOutput | undefined,
  /** The stored lease, when it's still this attempt's. */
  lease: { takenAt: number } | undefined,
): string | undefined {
  if (output === undefined || typeof output === "string") return output;
  if (lease === undefined || output.modifiedAt === undefined) return undefined;
  return output.modifiedAt >= lease.takenAt ? output.text : undefined;
}
