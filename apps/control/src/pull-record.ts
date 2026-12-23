import { pullRequests } from "@lgtmoose/db";
import { desc, sql } from "drizzle-orm";

/**
 * Which of a PR's `pull_requests` rows is its record, first. GitHub names are case-insensitive, but
 * the rows are unique by spelling, so a job with the name in lowercase once made a second row
 * (NIC-2132). The record is one with a reviewed head, else any; of several, the one with capitals:
 * GitHub's own spelling, which pushes use. That comes before the last updated because it never
 * changes: a PR must not switch rows between runs, or it loses its open findings and summary.
 */
export const recordFirst = [
  sql`${pullRequests.lastReviewedSha} is null`,
  // False sorts first.
  sql`${pullRequests.repo} = lower(${pullRequests.repo})`,
  desc(pullRequests.updatedAt),
  pullRequests.id,
] as const;
