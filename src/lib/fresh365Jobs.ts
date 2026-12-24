import crypto from "node:crypto";
import { Fresh365Delivery, Fresh365Event, Fresh365Selection, Fresh365Subscription } from "../models.js";

const CLAIM_TIMEOUT_MS = 5 * 60_000;
const RETRY_LIMIT = 5;
const dateKey = (date: Date) => date.toISOString().slice(0, 10);
const hashToken = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

async function processEvent(event: any) {
  const payload = event.payload ?? {};
  const subscription: any = await Fresh365Subscription.findOne({ _id: payload.subscriptionId, tenantId: event.tenantId }).lean();
  if (!subscription) throw new Error("SUBSCRIPTION_NOT_FOUND");
  const deliveryDate = new Date(`${String(payload.deliveryDate)}T00:00:00.000Z`);
  if (event.type === "GENERATE_DEFAULTS") {
    const cutoffAt = new Date(deliveryDate.getTime() + 20 * 60 * 60 * 1000);
    await Fresh365Selection.updateOne(
      { subscriptionId: subscription._id, deliveryDate },
      { $setOnInsert: { tenantId: subscription.tenantId, branchId: subscription.branchId, customerId: subscription.customerId, deliveryDate, cutoffAt, items: subscription.planSnapshot?.benefits?.entitlements?.dailyFixed ?? [], mainVegetableGrams: subscription.planSnapshot?.benefits?.entitlements?.mainVegetable?.grams ?? 0, varietyCount: 0, isDefault: true, status: "LOCKED" } },
      { upsert: true },
    );
  } else if (event.type === "GENERATE_DELIVERIES") {
    const selection: any = await Fresh365Selection.findOne({ subscriptionId: subscription._id, deliveryDate }).lean();
    const packageCode = `F365-${dateKey(deliveryDate)}-${String(subscription._id).slice(-8)}`;
    await Fresh365Delivery.updateOne(
      { subscriptionId: subscription._id, deliveryDate },
      { $setOnInsert: { tenantId: subscription.tenantId, branchId: subscription.branchId, subscriptionId: subscription._id, customerId: subscription.customerId, deliveryDate, packageCode, qrTokenHash: hashToken(crypto.randomBytes(24).toString("hex")), items: selection?.items ?? [], status: "PLANNED" } },
      { upsert: true },
    );
  } else if (event.type === "EXPIRE_SUBSCRIPTIONS") {
    await Fresh365Subscription.updateMany({ tenantId: event.tenantId, status: { $in: ["ACTIVE", "PAUSED"] }, endsAt: { $lte: new Date() } }, { $set: { status: "EXPIRED" } });
  } else throw new Error("UNKNOWN_FRESH365_EVENT");
}

export async function runFresh365Jobs(limit = 20): Promise<number> {
  let processed = 0;
  for (let i = 0; i < limit; i += 1) {
    const now = new Date();
    const event: any = await Fresh365Event.findOneAndUpdate(
      { status: { $in: ["PENDING", "FAILED"] }, attempts: { $lt: RETRY_LIMIT }, availableAt: { $lte: now } },
      { $set: { status: "PROCESSING" }, $inc: { attempts: 1 } },
      { sort: { availableAt: 1, createdAt: 1 }, new: true },
    ).lean();
    if (!event) break;
    try {
      await processEvent(event);
      await Fresh365Event.updateOne({ _id: event._id, status: "PROCESSING" }, { $set: { status: "COMPLETED", lastError: null } });
    } catch (error) {
      const attempts = Number(event.attempts ?? 1); const delay = Math.min(60 * 60_000, 1_000 * 2 ** Math.max(0, attempts - 1));
      await Fresh365Event.updateOne({ _id: event._id, status: "PROCESSING" }, { $set: { status: "FAILED", lastError: error instanceof Error ? error.message : "Unknown Fresh365 job error", availableAt: new Date(Date.now() + delay) } });
    }
    processed += 1;
  }
  return processed;
}

export function startFresh365Worker(): NodeJS.Timeout {
  return setInterval(() => void runFresh365Jobs().catch(() => undefined), CLAIM_TIMEOUT_MS / 5);
}
