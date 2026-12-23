import { fifoId, reviewJobGroupId } from "@lgtmoose/core";
import { describe, expect, it } from "vitest";
import { sqsJobQueue } from "./conversation-aws.js";
import { sqsOnboardingReviewQueue } from "./dashboard-onboarding.js";
import type { DispatchJob } from "./dispatch.js";
import { sqsConversationQueue } from "./dispatch-aws.js";
import { sqsReconcileQueue } from "./reconcile-aws.js";

type Client = Parameters<typeof sqsJobQueue>[0];

/** Every sender in this app that queues a PR's job on a FIFO queue. The gateway has its own test. */
const SENDERS: Record<string, (client: Client, job: DispatchJob) => Promise<void>> = {
  conversation: (client, job) => sqsConversationQueue(client, "q").send(job),
  command: (client, job) => sqsJobQueue(client, "q").send(job),
  onboarding: (client, job) => sqsOnboardingReviewQueue(client, "q")(job),
  reconciler: (client, job) =>
    sqsReconcileQueue(client, "q").send(job, {
      groupId: reviewJobGroupId(job),
      dedupeId: job.deliveryId,
    }),
};

async function sentIds(sender: string, repo: string, deliveryId: string) {
  const sent: unknown[] = [];
  const client = {
    send: async ({ input }: { input: Record<string, unknown> }) =>
      sent.push([input.MessageGroupId, input.MessageDeduplicationId]),
  } as unknown as Client;
  await SENDERS[sender]?.(client, {
    kind: "comment",
    deliveryId,
    installationId: 7,
    repo,
    prNumber: 12,
    headSha: "a".repeat(40),
    actor: "dev",
    receivedAt: "2026-11-14T00:01:00.000Z",
    eventAt: "2026-11-14T00:00:02.000Z",
  });
  return sent;
}

describe.each(Object.keys(SENDERS))("FIFO IDs from the %s sender (NIC-2127)", (sender) => {
  it("keeps IDs SQS accepts as they are, up to 128 characters", async () => {
    const repo = `${"o".repeat(39)}/${"r".repeat(85)}`;
    const group = `${repo}#12`;
    expect(group).toHaveLength(128);
    expect(await sentIds(sender, repo, "d-1")).toEqual([[group, "d-1"]]);
  });

  it("shortens longer ones as the gateway does", async () => {
    const repo = `${"o".repeat(39)}/${"r".repeat(86)}`;
    const delivery = "d".repeat(129);
    expect(await sentIds(sender, repo, delivery)).toEqual([
      [fifoId(`${repo}#12`), fifoId(delivery)],
    ]);
  });
});
