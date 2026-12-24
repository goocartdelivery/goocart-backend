import mongoose from "mongoose";
import { logHold } from "./stockMovement.js";
import { AuditLog, Product, Reservation } from "../models.js";
import { connectDb, isDbReady, logDbSkip } from "./db.js";

// How long a hold survives before the sweep releases it back to stock.
// Checkout today is synchronous (reserve and consume happen in the same
// request), so this window is mostly a safety net; it becomes load-bearing
// once order confirmation gains an async step (e.g. a payment callback).
export const RESERVATION_TTL_MS = Number(process.env.INVENTORY_RESERVATION_TTL_MS) || 5 * 60_000;

export type ReserveLine = { productId: unknown; quantity: number };
export type HeldReservation = { productId: string; reservationId: string; quantity: number };

export type ReserveResult =
  | { ok: true; reservations: HeldReservation[] }
  | { ok: false; code: "OUT_OF_STOCK"; productId: string };

/**
 * Atomically holds stock for every line in a cart. All-or-nothing: if any
 * line can't be reserved, the whole attempt rolls back so a multi-item
 * order never ends up holding some items but not others. Each line's
 * decrement is itself guarded (stock >= quantity) so two customers racing
 * for the last unit can never both succeed.
 */
export async function reserveLinesInSession(lines: ReserveLine[], customerId: unknown, session: mongoose.ClientSession, ttlMs = RESERVATION_TTL_MS): Promise<ReserveResult> {
  const held: HeldReservation[] = [];
  for (const line of lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity<=0) throw new Error("INVALID_RESERVATION_QUANTITY");
    const product = await Product.findOneAndUpdate(
      { _id: line.productId, stock: { $gte: line.quantity } },
      { $inc: { stock: -line.quantity } },
      { new: true, session },
    );
    if (!product) {
      const err = new Error("OUT_OF_STOCK") as Error & { productId: string };
      err.productId = String(line.productId);
      throw err;
    }
    const [reservation] = await Reservation.create(
      [{ tenantId:product.tenantId, branchId:product.branchId, productId: product._id, vendorId: product.vendorId, quantity: line.quantity, customerId, status: "RESERVED", expiresAt: new Date(Date.now() + Math.max(1_000, ttlMs)) }],
      { session },
    );
    await logHold(session,reservation,product,"RESERVED");
    held.push({ productId: String(product._id), reservationId: String(reservation._id), quantity: line.quantity });
  }
  return { ok: true, reservations: held };
}

export async function reserveLines(lines: ReserveLine[], customerId: unknown, ttlMs = RESERVATION_TTL_MS): Promise<ReserveResult> {
  const session = await mongoose.startSession();
  try {
    let result: ReserveResult = { ok: true, reservations: [] };
    await session.withTransaction(async () => {
      try {
        result = await reserveLinesInSession(lines, customerId, session, ttlMs);
      } catch (e) {
        throw e;
      }
    });
    return result;
  } catch (e) {
    const productId = (e as { productId?: string }).productId;
    if (productId) return { ok: false, code: "OUT_OF_STOCK", productId };
    throw e;
  } finally {
    await session.endSession();
  }
}

/** Ties a hold to the order it was made for once that order is confirmed. */
export async function consumeReservations(reservationIds: unknown[], orderId: unknown, session?: mongoose.ClientSession): Promise<void> {
  if (!reservationIds.length) return;
  if (!session) return mongoose.connection.transaction(tx=>consumeReservations(reservationIds,orderId,tx));
  for (const id of reservationIds) {
    const reservation=await Reservation.findOneAndUpdate({ _id:id,status:{ $in: ["RESERVED", "ALLOCATED"] },expiresAt:{$gt:new Date()} },
      {$set:{status:"CONSUMED",orderId}},{session,new:true});
    if(!reservation) throw new Error("RESERVATION_EXPIRED");
    const product=await Product.findById(reservation.productId).session(session).lean();
    await logHold(session,reservation,product,"SOLD");
  }
}

/**
 * Returns held stock to the product and closes out the reservation. Only
 * ever acts on reservations still in RESERVED — calling this twice, or on
 * something already CONSUMED, is a safe no-op rather than double-crediting
 * stock.
 */
export async function releaseReservationsInSession(reservationIds: unknown[], session: mongoose.ClientSession, toStatus: "RELEASED" | "EXPIRED" = "RELEASED"): Promise<number> {
  if (!reservationIds.length) return 0;
  let released = 0;
  const reservations = await Reservation.find({ _id: { $in: reservationIds }, status: { $in: ["RESERVED", "ALLOCATED"] } }).session(session);
  for (const reservation of reservations) {
    const product=await Product.findOneAndUpdate({ _id: reservation.productId }, { $inc: { stock: reservation.quantity } }, { session,new:true });
    await logHold(session,reservation,product,toStatus);
    reservation.status = toStatus;
    await reservation.save({ session });
    released += 1;
  }
  return released;
}

export async function releaseReservations(reservationIds: unknown[], toStatus: "RELEASED" | "EXPIRED" = "RELEASED"): Promise<number> {
  if (!reservationIds.length) return 0;
  const session = await mongoose.startSession();
  try { return await session.withTransaction(() => releaseReservationsInSession(reservationIds, session, toStatus)); }
  finally { await session.endSession(); }
}

/** Sweeps holds nobody consumed in time and gives the stock back. */
export async function sweepExpiredReservations(): Promise<number> {
  const stale = await Reservation.find({ status: "RESERVED", expiresAt: { $lte: new Date() } }, { _id: 1 }).limit(200).lean();
  if (!stale.length) return 0;
  const released = await releaseReservations(stale.map((r) => r._id), "EXPIRED");
  if (released) {
    await AuditLog.create({ actorId: null, actorRole: "system", action: "inventory.reservation_expired", entityType: "reservation", entityId: null, after: { count: released } });
  }
  return released;
}

const SWEEP_INTERVAL_MS = 30_000;

export function startReservationWatchdog(): NodeJS.Timeout {
  return setInterval(() => void runReservationSweep().catch((e) => logDbSkip("Reservation watchdog", e)), SWEEP_INTERVAL_MS);
}

async function runReservationSweep(): Promise<void> {
  if (!isDbReady()) {
    try {
      await connectDb();
    } catch (e) {
      logDbSkip("Reservation watchdog", e);
      return;
    }
  }
  await sweepExpiredReservations();
}
