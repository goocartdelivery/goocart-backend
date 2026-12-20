import { randomUUID } from "node:crypto";
import { Order, ServiceOrder, User } from "../models.js";
import { ACTIVE_DELIVERY_STATUSES } from "./orderState.js";

const ACTIVE_SERVICE_STATUSES = ["PARTNER_ASSIGNED", "ARRIVING", "IN_PROGRESS", "PICKED_UP", "IN_TRANSIT", "DELIVERY_FAILED", "RETURNING"];
const CAPACITY_LOCK_MS = 15_000;

export type PartnerWorkType = "FOOD" | "PARCEL" | "RIDE";
export type PartnerWorkload = { foodOrders: number; parcels: number; rides: number };

export async function getPartnerWorkload(partnerId: unknown): Promise<PartnerWorkload> {
  const [foodOrders, storeDeliveries, parcels, rides] = await Promise.all([
    Order.countDocuments({ partnerId, status: { $in: ACTIVE_DELIVERY_STATUSES } }),
    ServiceOrder.countDocuments({ partnerId, service: { $in: ["Grocery", "Vegetables", "Mart", "Medicine", "Meat"] }, status: { $in: ACTIVE_SERVICE_STATUSES } }),
    ServiceOrder.countDocuments({ partnerId, service: "Parcel", status: { $in: ACTIVE_SERVICE_STATUSES } }),
    ServiceOrder.countDocuments({ partnerId, service: "Bike Taxi", status: { $in: ACTIVE_SERVICE_STATUSES } }),
  ]);
  return { foodOrders: foodOrders + storeDeliveries, parcels, rides };
}

export function hasPartnerCapacity(workload: PartnerWorkload, type: PartnerWorkType, maxFoodOrders: number): boolean {
  if (type === "FOOD") return workload.foodOrders < maxFoodOrders;
  if (type === "PARCEL") return workload.parcels < 1;
  return workload.rides < 1;
}

/**
 * Serializes capacity checks for one partner so simultaneous food/parcel/ride
 * claims cannot consume the same slot. The short lease self-clears after a
 * process crash; all task writes happen while the lock is held.
 */
export async function withPartnerCapacityLock<T>(
  partnerId: unknown,
  fn: (partner: any) => Promise<T>,
): Promise<{ acquired: false } | { acquired: true; value: T }> {
  const token = randomUUID();
  const now = new Date();
  const partner: any = await User.findOneAndUpdate(
    {
      _id: partnerId,
      role: "DELIVERY_PARTNER",
      status: "ACTIVE",
      partnerApprovalStatus: "APPROVED",
      partnerOnline: true,
      $or: [
        { partnerCapacityLockUntil: { $exists: false } },
        { partnerCapacityLockUntil: null },
        { partnerCapacityLockUntil: { $lte: now } },
      ],
    },
    { $set: { partnerCapacityLockToken: token, partnerCapacityLockUntil: new Date(now.getTime() + CAPACITY_LOCK_MS) } },
    { new: true },
  ).lean();
  if (!partner) return { acquired: false };
  try {
    return { acquired: true, value: await fn(partner) };
  } finally {
    await User.updateOne({ _id: partnerId, partnerCapacityLockToken: token }, { $unset: { partnerCapacityLockToken: 1, partnerCapacityLockUntil: 1 } });
  }
}

export async function refreshPartnerBusy(partnerId: unknown): Promise<boolean> {
  const workload = await getPartnerWorkload(partnerId);
  const busy = workload.foodOrders + workload.parcels + workload.rides > 0;
  await User.updateOne({ _id: partnerId }, { $set: { partnerBusy: busy } });
  return busy;
}
