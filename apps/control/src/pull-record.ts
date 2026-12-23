import { pullRequests } from "@lgtmoose/db";
import { desc, sql } from "drizzle-orm";

/**
 * Which of a PR's `pull_requests` rows is its record, first. GitHub names are case-insensitive, but
 * the rows are unique by spelling, so a job with another spelling once made a second row
 * (NIC-2132). The record is one with a reviewed head, else any; of several, the last updated.
 */
export const recordFirst = [
  sql`${pullRequests.lastReviewedSha} is null`,
  desc(pullRequests.updatedAt),
  pullRequests.id,
] as const;
