import type { Bank } from "./bank.js";
import type { Db, Payout } from "./db.js";

export async function sendPayout(
  db: Db,
  bank: Bank,
  orgId: string,
  amountCents: number,
): Promise<Payout> {
  const { payoutAccountId } = await db.settings.get(orgId);
  const { transferId } = await bank.transfer({ accountId: payoutAccountId, amountCents });
  return db.payouts.insert({
    orgId,
    accountId: payoutAccountId,
    transferId,
    amountCents,
    status: "sent",
  });
}
