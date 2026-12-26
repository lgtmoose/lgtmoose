import { outputAttempt, parseAttempt } from "@lgtmoose/pipeline";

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

/**
 * The batch's output, when the failed attempt at `position` wrote it (NIC-2473): S3 wrote it in a
 * later second than `previous`, the record of the attempt just before. That one must have been
 * judged from its output, so its task had written it and writes no other. Undefined when it can't
 * be told: that record is missing (nothing ran there, or it wasn't recorded), was of an attempt
 * that never ran or failed, or a write time is missing.
 */
export function failedOutput(
  output: StoredOutput | undefined,
  previous: StoredOutput | undefined,
  position: number,
): string | undefined {
  const attempt = parseAttempt(previous?.text);
  if (attempt?.position !== position - 1 || outputAttempt([attempt]) < 0) return undefined;
  if (output?.modifiedAt === undefined || previous?.modifiedAt === undefined) return undefined;
  // S3's times are whole seconds: the same one can't tell.
  return output.modifiedAt > previous.modifiedAt ? output.text : undefined;
}
