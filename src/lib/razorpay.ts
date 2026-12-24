import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { currentTenantScope } from "./tenantContext.js";
import { PaymentIntent } from "../models.js";

function paymentScope() {
  const scope=currentTenantScope();
  return {tenantId:scope?.tenantId??null,branchId:scope?.branchIds[0]??null};
}
type PaymentScope = "FOOD" | "SERVICE";
export const PAYMENT_RESERVATION_TTL_MS = 15 * 60_000;

export class RazorpayError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

function credentials() {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    throw new RazorpayError("PAYMENT_GATEWAY_UNAVAILABLE", "Online payment is not configured yet. Choose cash on delivery or contact support.", 503);
  }
  return { keyId, keySecret };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function paymentIdempotencyKey(body: unknown, supplied?: unknown): string {
  const explicit = String(supplied ?? "").trim();
  return explicit ? explicit.slice(0, 128) : createHash("sha256").update(stableJson(body)).digest("hex");
}

async function razorpayRequest(path: string, method: "GET" | "POST", body?: Record<string, unknown>) {
  const { keyId, keySecret } = credentials();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      signal: controller.signal,
      headers: {
        authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({})) as Record<string, any>;
    if (!response.ok) {
      throw new RazorpayError("RAZORPAY_REQUEST_FAILED", "Razorpay could not process this payment request. Please try again.", response.status >= 500 ? 502 : 400);
    }
    return data;
  } catch (error) {
    if (error instanceof RazorpayError) throw error;
    throw new RazorpayError("RAZORPAY_UNREACHABLE", "Couldn't reach Razorpay. Check your connection and try again.", 502);
  } finally {
    clearTimeout(timer);
  }
}

export async function findRazorpayIntent(intentId: string, customerId: unknown, scope: PaymentScope) {
  return PaymentIntent.findOne({ _id: intentId, customerId, scope, ...paymentScope() });
}

export async function findCompletedRazorpayIntent(customerId: unknown, scope: PaymentScope, idempotencyKey: string) {
  return PaymentIntent.findOne({ customerId, scope, idempotencyKey, status: "COMPLETED", ...paymentScope() });
}

export async function findRazorpayIntentByKey(customerId: unknown, scope: PaymentScope, idempotencyKey: string) {
  return PaymentIntent.findOne({ customerId, scope, idempotencyKey, ...paymentScope() });
}

export async function createRazorpayPaymentIntent(args: {
  customerId: unknown;
  scope: PaymentScope;
  amountRupees: number;
  idempotencyKey?: unknown;
  payload: Record<string, unknown>;
  reservationIds?: unknown[];
}) {
  const { keyId } = credentials();
  const amountPaise = Math.round(Number(args.amountRupees) * 100);
  if (!Number.isSafeInteger(amountPaise) || amountPaise < 100) {
    throw new RazorpayError("INVALID_PAYMENT_AMOUNT", "The payable amount must be at least ₹1.", 400);
  }
  const idempotencyKey = paymentIdempotencyKey(args.payload, args.idempotencyKey);
  const filter={customerId:args.customerId,scope:args.scope,idempotencyKey,...paymentScope()};
  let intent: any = await PaymentIntent.findOne(filter);
  const now = new Date();

  if (intent && !["COMPLETED", "PENDING", "VERIFIED", "FAILED"].includes(intent.status)) {
    throw new RazorpayError("PAYMENT_IN_PROGRESS", "This payment is already being processed. Check its status before retrying.", 409);
  }
  if (intent?.status === "COMPLETED") return { completed: true as const, intent };
  if (intent && ["PENDING", "VERIFIED"].includes(intent.status) && intent.expiresAt > now) {
    if (intent.amountPaise !== amountPaise || stableJson(intent.payload) !== stableJson(args.payload)) {
      throw new RazorpayError("PAYMENT_AMOUNT_CHANGED", "Your order changed. Start checkout again to get the correct amount.", 409);
    }
    return { completed: false as const, payment: { intentId: String(intent._id), keyId: intent.keyId, orderId: intent.razorpayOrderId, amount: intent.amountPaise, currency: "INR" as const } };
  }
  if (intent && ["PENDING", "VERIFIED"].includes(intent.status)) {
    throw new RazorpayError("PAYMENT_ATTEMPT_EXPIRED", "This payment attempt expired. Go back to checkout and start again.", 409);
  }

  if (intent) {
    intent.amountPaise = amountPaise;
    intent.payload = args.payload;
    intent.status = "CREATING";
    intent.keyId = keyId;
    intent.razorpayOrderId = null;
    intent.razorpayPaymentId = null;
    intent.reservationIds = args.reservationIds ?? [];
    intent.expiresAt = new Date(now.getTime() + PAYMENT_RESERVATION_TTL_MS);
    intent.cleanupAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    await intent.save();
  } else {
    try {
      intent = await PaymentIntent.create({
        ...paymentScope(),
        customerId: args.customerId,
        scope: args.scope,
        idempotencyKey,
        amountPaise,
        payload: args.payload,
        keyId,
        status: "CREATING",
        reservationIds: args.reservationIds ?? [],
        expiresAt: new Date(now.getTime() + PAYMENT_RESERVATION_TTL_MS),
        cleanupAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      });
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
      const winner: any = await PaymentIntent.findOne(filter);
      if (!winner) throw error;
      if (["PENDING", "VERIFIED"].includes(winner.status) && winner.amountPaise === amountPaise) {
        return { completed: false as const, payment: { intentId: String(winner._id), keyId: winner.keyId, orderId: winner.razorpayOrderId, amount: winner.amountPaise, currency: "INR" as const } };
      }
      throw new RazorpayError("PAYMENT_ALREADY_STARTED", "A payment attempt is already being prepared. Please try again in a moment.", 409);
    }
  }

  let providerOrder: Record<string, any>;
  try {
    providerOrder = await razorpayRequest("/orders", "POST", {
      amount: amountPaise,
      currency: "INR",
      receipt: `GC${randomUUID().replaceAll("-", "").slice(0, 30)}`,
      notes: { paymentIntentId: String(intent._id), customerId: String(args.customerId), scope: args.scope, idempotencyKey },
    });
  } catch (error) {
    intent.status = "FAILED";
    await intent.save();
    throw error;
  }
  if (!providerOrder.id || Number(providerOrder.amount) !== amountPaise || providerOrder.currency !== "INR") {
    intent.status = "FAILED";
    await intent.save();
    throw new RazorpayError("RAZORPAY_ORDER_INVALID", "Razorpay returned an invalid payment order. Please try again.", 502);
  }
  intent.razorpayOrderId = providerOrder.id;
  intent.status = "PENDING";
  await intent.save();
  return { completed: false as const, payment: { intentId: String(intent._id), keyId, orderId: providerOrder.id, amount: amountPaise, currency: "INR" as const } };
}

export async function verifyRazorpayPayment(args: {
  intent: any;
  paymentId: string;
  signature: string;
  expectedAmountRupees: number;
}) {
  const { keySecret } = credentials();
  const intent = args.intent;
  if (!["PENDING", "VERIFIED"].includes(intent.status) || (intent.razorpayPaymentId && intent.razorpayPaymentId !== args.paymentId)) {
    throw new RazorpayError("PAYMENT_STATE_CHANGED", "Check the existing payment status before retrying.", 409);
  }
  const expectedPaise = Math.round(Number(args.expectedAmountRupees) * 100);
  if (expectedPaise !== Number(intent.amountPaise)) {
    throw new RazorpayError("PAYMENT_AMOUNT_MISMATCH", "The checkout total changed. Contact support before placing this order.", 409);
  }
  if (!intent.razorpayOrderId || !args.paymentId || !/^[a-f0-9]{64}$/i.test(args.signature)) {
    throw new RazorpayError("PAYMENT_CONFIRMATION_MISSING", "Razorpay did not return a complete payment confirmation.", 400);
  }
  const expectedSignature = createHmac("sha256", keySecret).update(`${intent.razorpayOrderId}|${args.paymentId}`).digest();
  const receivedSignature = Buffer.from(args.signature, "hex");
  if (receivedSignature.length !== expectedSignature.length || !timingSafeEqual(receivedSignature, expectedSignature)) {
    throw new RazorpayError("PAYMENT_SIGNATURE_INVALID", "Razorpay could not verify this payment. No order was placed.", 400);
  }

  const [payment, providerOrder] = await Promise.all([
    razorpayRequest(`/payments/${encodeURIComponent(args.paymentId)}`, "GET"),
    razorpayRequest(`/orders/${encodeURIComponent(intent.razorpayOrderId)}`, "GET"),
  ]);
  if (
    payment.order_id !== intent.razorpayOrderId || Number(payment.amount) !== expectedPaise || payment.currency !== "INR" ||
    Number(providerOrder.amount) !== expectedPaise || providerOrder.currency !== "INR" ||
    String(providerOrder.notes?.paymentIntentId ?? "") !== String(intent._id) ||
    String(providerOrder.notes?.customerId ?? "") !== String(intent.customerId)
  ) {
    throw new RazorpayError("PAYMENT_DETAILS_MISMATCH", "The payment details do not match this order. No order was placed.", 400);
  }

  let verifiedPayment = payment;
  if (payment.status === "authorized") {
    verifiedPayment = await razorpayRequest(`/payments/${encodeURIComponent(args.paymentId)}/capture`, "POST", { amount: expectedPaise, currency: "INR" });
  }
  if (verifiedPayment.status !== "captured") {
    throw new RazorpayError("PAYMENT_NOT_CAPTURED", "The payment is not complete yet. Please check your payment app and try again.", 409);
  }
  // Persist the verified provider ID before any compensation attempt.
  const verified = await PaymentIntent.findOneAndUpdate({
    _id: intent._id, status: { $in: ["PENDING", "VERIFIED"] }, razorpayOrderId: intent.razorpayOrderId,
    razorpayPaymentId: { $in: [null, args.paymentId] }, amountPaise: expectedPaise,
  }, { $set: { status: "VERIFIED", razorpayPaymentId: args.paymentId, verifiedAt: new Date() }, $unset: { cleanupAt: 1 } }, { new: true });
  if (!verified) throw new RazorpayError("PAYMENT_STATE_CHANGED", "This payment has already been processed.", 409);
  Object.assign(intent, { status: verified.status, razorpayPaymentId: args.paymentId, verifiedAt: verified.verifiedAt });
  if (new Date(intent.expiresAt).getTime() <= Date.now()) {
    await refundRazorpayPayment(intent);
    throw new RazorpayError("PAYMENT_ATTEMPT_EXPIRED", "The payment attempt expired, so a refund was started. Go back to checkout and place the order again.", 409);
  }
}

export async function refundRazorpayPayment(intent: any) {
  if (!intent?.razorpayPaymentId) throw new RazorpayError("REFUND_PAYMENT_MISSING", "A verified payment is required.", 409);
  const filter = { _id: intent._id, razorpayPaymentId: intent.razorpayPaymentId, resourceId: null };
  const held = await PaymentIntent.findOneAndUpdate({ ...filter, status: "VERIFIED" },
    { $set: { status: "REFUND_PENDING" }, $unset: { cleanupAt: 1 } }, { new: true });
  if (!held) throw new RazorpayError("REFUND_STATE_CHANGED", "Check the payment status before requesting another refund.", 409);
  try {
    const refund = await razorpayRequest(`/payments/${encodeURIComponent(intent.razorpayPaymentId)}/refund`, "POST", {
      amount: held.amountPaise,
      notes: { paymentIntentId: String(held._id), reason: "Order could not be completed" },
    });
    if (!refund.id || refund.payment_id !== held.razorpayPaymentId || refund.amount !== held.amountPaise ||
        refund.currency !== "INR" || !["pending", "processed"].includes(refund.status)) throw new Error("Unexpected refund response");
    const status = refund.status === "processed" ? "REFUNDED" : "REFUND_PENDING";
    await PaymentIntent.updateOne({ ...filter, status: "REFUND_PENDING" }, { $set: { status, refundId: refund.id } });
    Object.assign(intent, { status, refundId: refund.id });
  } catch {
    // A timeout may follow a successful provider request. Never submit a second refund blindly.
    await PaymentIntent.updateOne({ ...filter, status: "REFUND_PENDING" }, { $set: { status: "REFUND_REVIEW" } });
    throw new RazorpayError("REFUND_REVIEW", "Refund unconfirmed. Contact support for a payment review.", 502);
  }
}

export async function completeRazorpayIntent(intent: any, resourceType: "Order" | "ServiceOrder" | "Fresh365Subscription", resourceId: unknown, session?: import("mongoose").ClientSession) {
  const result = await PaymentIntent.updateOne({ _id: intent._id, $or: [
    { status: "VERIFIED" }, { status: "COMPLETED", resourceId, resourceType }
  ] }, { $set: { status: "COMPLETED", resourceType, resourceId }, $unset: { cleanupAt: 1 } },{session});
  if (!result.matchedCount) throw new RazorpayError("PAYMENT_STATE_CHANGED", "Payment needs review.", 409);
  Object.assign(intent, { status: "COMPLETED", resourceType, resourceId });
}
