import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request, Response, NextFunction } from "express";
import { Otp, Session, User, type UserDoc } from "../models.js";
import { sendOtpEmail, sendPasswordResetEmail } from "./email.js";
import { sendSms } from "./sms.js";
import { logOtpEvent } from "./otpLog.js";

const SESSION_TTL_DAYS = 30;
const OTP_TTL_MINUTES = 5;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_PER_WINDOW = 5;
const OTP_WINDOW_MINUTES = 10;

// "ADMIN" is retained for the existing local dashboard/seed data. The
// frontend already recognizes it as an admin role, so omitting it here made
// the dashboard load successfully while every protected admin action failed.
const ADMIN_ROLES = ["ADMIN", "SUPER_ADMIN", "OPERATIONS_ADMIN", "FINANCE_ADMIN", "SUPPORT_ADMIN", "MARKETING_ADMIN", "CITY_ADMIN"];

export function canAdmin(u: { role: string }) {
  return ADMIN_ROLES.includes(u.role);
}
export function canVendor(u: { role: string }) {
  return u.role === "VENDOR_OWNER" || u.role === "VENDOR_MANAGER" || u.role === "VENDOR_STAFF";
}
export function canPartner(u: { role: string }) {
  return u.role === "DELIVERY_PARTNER";
}

/** Phone numbers are unique within an app's account space, not platform-wide. */
export function phoneScopeForRole(role: string): "CUSTOMER" | "VENDOR" | "PARTNER" | "PLATFORM" {
  if (role === "CUSTOMER") return "CUSTOMER";
  if (["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(role)) return "VENDOR";
  if (role === "DELIVERY_PARTNER") return "PARTNER";
  return "PLATFORM";
}

export function phoneScopeForApp(app: string): "CUSTOMER" | "VENDOR" | "PARTNER" | null {
  if (app === "customer" || app === "CUSTOMER") return "CUSTOMER";
  if (app === "vendor" || app === "VENDOR") return "VENDOR";
  if (app === "partner" || app === "PARTNER") return "PARTNER";
  return null;
}
/** Call-center staff who place phone orders in the admin portal (Orders only). */
export function canTelecaller(u: { role: string }) {
  return u.role === "TELECALLER";
}
/** Admin or telecaller — phone-order placement and related lookup APIs. */
export function canPhoneOrder(u: { role: string }) {
  return canAdmin(u) || canTelecaller(u);
}

/**
 * VENDOR_OWNER always has every permission — they created/own the store and
 * an admin has not necessarily set an explicit list for them. Every other
 * vendor login (manager, staff) is gated strictly by what admin assigned.
 */
export function hasVendorPermission(u: { role: string; vendorPermissions?: string[] }, permission: string): boolean {
  if (u.role === "VENDOR_OWNER") return true;
  return (u.vendorPermissions ?? []).includes(permission);
}

/** Account eligibility is separate from per-service workload capacity. */
export function isPartnerEligible(u: {
  status: string;
  partnerApprovalStatus?: string;
  partnerOnline?: boolean;
}): boolean {
  return u.status === "ACTIVE" && u.partnerApprovalStatus === "APPROVED" && Boolean(u.partnerOnline);
}

export function defaultRoleForEmail(email: string): string {
  const e = email.toLowerCase();
  const list = (k: string) => (process.env[k] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (list("ADMIN_USER_EMAILS").includes(e)) return "SUPER_ADMIN";
  if (list("VENDOR_USER_EMAILS").includes(e)) return "VENDOR_OWNER";
  if (list("PARTNER_USER_EMAILS").includes(e)) return "DELIVERY_PARTNER";
  return "CUSTOMER";
}

// New passwords use bcrypt. Imported D1 accounts keep their PBKDF2 hash until
// the first successful login, so existing customers are not locked out during
// the database migration.
export const hashPassword = (plain: string) => bcrypt.hash(plain, 12);
export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  if (!hash.startsWith("pbkdf2$")) return bcrypt.compare(plain, hash);

  const [algorithm, iterationsText, saltHex, expectedHex] = hash.split("$");
  const iterations = Number(iterationsText);
  if (
    algorithm !== "pbkdf2" ||
    !Number.isSafeInteger(iterations) ||
    iterations < 1 ||
    !/^[0-9a-f]+$/i.test(saltHex ?? "") ||
    !/^[0-9a-f]+$/i.test(expectedHex ?? "")
  ) {
    return false;
  }

  const expected = Buffer.from(expectedHex, "hex");
  const actual = await new Promise<Buffer>((resolve, reject) => {
    crypto.pbkdf2(plain, Buffer.from(saltHex, "hex"), iterations, expected.length, "sha256", (error, value) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");

export async function createSession(userId: unknown, meta: { ip?: string; userAgent?: string }): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  await Session.create({
    userId,
    tokenHash: sha256(token),
    expiresAt: new Date(Date.now() + SESSION_TTL_DAYS * 86400_000),
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
  return token;
}

/** Atomically revoke the presented session before issuing its replacement. */
export async function rotateSession(token: string, userId: unknown, meta: { ip?: string; userAgent?: string }): Promise<string | null> {
  const revoked = await Session.updateOne(
    { tokenHash: sha256(token), userId, revokedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { revokedAt: new Date() } },
  );
  if (revoked.modifiedCount !== 1) return null;
  return createSession(userId, meta);
}

/** Revokes every active session for a user — used after a password reset, so a session an attacker already held is cut off immediately. */
export async function revokeAllSessions(userId: unknown): Promise<void> {
  await Session.updateMany({ userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

export async function revokeSession(token: string): Promise<void> {
  await Session.updateOne({ tokenHash: sha256(token), revokedAt: null }, { $set: { revokedAt: new Date() } });
}

function sessionCookieSecureFlag(): string {
  // Production defaults to Secure, but HTTP-only hosts (raw EC2 IP / S3 website
  // fronted without TLS) must opt out via COOKIE_SECURE=false or browsers
  // silently drop the session cookie.
  const explicit = process.env.COOKIE_SECURE?.trim().toLowerCase();
  if (explicit === "false" || explicit === "0") return "";
  if (explicit === "true" || explicit === "1") return "; Secure";
  return process.env.NODE_ENV === "production" ? "; Secure" : "";
}

export function setSessionCookie(res: Response, token: string): void {
  const secure = sessionCookieSecureFlag();
  res.append(
    "set-cookie",
    `goocart_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_DAYS * 86400}${secure}`,
  );
}

export function clearSessionCookie(res: Response): void {
  const secure = sessionCookieSecureFlag();
  res.append("set-cookie", `goocart_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

export async function userFromToken(token: string): Promise<UserDoc | null> {
  const session = await Session.findOne({ tokenHash: sha256(token), revokedAt: null, expiresAt: { $gt: new Date() } }).lean();
  if (!session) return null;
  const user = await User.findById(session.userId).lean<UserDoc>();
  return user && user.status === "ACTIVE" ? user : null;
}

// --- OTP ------------------------------------------------------------------

export type OtpIssueResult =
  | { ok: true; delivered: boolean; reason?: string }
  | { ok: false; code: "COOLDOWN" | "RATE_LIMITED"; message: string };

// Never printed unless this is explicitly not a production process — a code
// logged to stdout in production is a code an attacker with log access can
// use, and most hosts (this one included) treat NODE_ENV=production as the
// default in a deployed environment.
const isProduction = () => process.env.NODE_ENV === "production";

export async function issueOtp(identifier: string, purpose: string): Promise<OtpIssueResult> {
  const isEmail = identifier.includes("@");
  logOtpEvent("OTP_REQUESTED", { identifier, purpose });

  const last: any = await Otp.findOne({ identifier, purpose }).sort({ createdAt: -1 }).lean();
  if (last && Date.now() - new Date(last.createdAt).getTime() < OTP_RESEND_COOLDOWN_SECONDS * 1000) {
    logOtpEvent(isEmail ? "EMAIL_OTP_FAILED" : "PHONE_OTP_FAILED", { identifier, purpose, reason: "COOLDOWN" });
    return { ok: false, code: "COOLDOWN", message: `Please wait ${OTP_RESEND_COOLDOWN_SECONDS} seconds before requesting another code.` };
  }

  const recent = await Otp.countDocuments({ identifier, purpose, createdAt: { $gt: new Date(Date.now() - OTP_WINDOW_MINUTES * 60_000) } });
  if (recent >= OTP_MAX_PER_WINDOW) {
    logOtpEvent(isEmail ? "EMAIL_OTP_FAILED" : "PHONE_OTP_FAILED", { identifier, purpose, reason: "RATE_LIMITED" });
    return { ok: false, code: "RATE_LIMITED", message: "Too many codes requested. Try again later." };
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  await Otp.create({
    identifier,
    purpose,
    codeHash: sha256(code),
    expiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60_000),
  });

  // isEmail already determined above
  if (!isEmail) {
    const smsMessage = `Your GooCart verification code is ${code}. This code expires in 5 minutes. Do not share this code with anyone.`;
    const smsResult = await sendSms(identifier, smsMessage, code);
    if (smsResult.delivered) {
      logOtpEvent("SMS_OTP_SENT", { identifier, purpose });
    } else {
      logOtpEvent("SMS_SEND_FAILED", { identifier, purpose, reason: smsResult.reason });
      if (!isProduction() && process.env.ALLOW_DEV_OTP_LOG === "true") console.log(`[DEV OTP — SMS not delivered] ${identifier}`);
    }
    return { ok: true, delivered: smsResult.delivered, reason: smsResult.reason };
  }

  const result = purpose === "PASSWORD_RESET" ? await sendPasswordResetEmail(identifier, code) : await sendOtpEmail(identifier, code);
  if (result.delivered) {
    logOtpEvent("EMAIL_OTP_SENT", { identifier, purpose });
  } else {
    logOtpEvent("EMAIL_SEND_FAILED", { identifier, purpose, reason: result.reason });
    if (!isProduction() && process.env.ALLOW_DEV_OTP_LOG === "true") console.log(`[DEV OTP — email not delivered] ${identifier}`);
  }
  return { ok: true, delivered: result.delivered, reason: result.reason };
}


export async function consumeOtp(identifier: string, purpose: string, code: string): Promise<boolean> {
  const isEmail = identifier.includes("@");
  const doc = await Otp.findOne({ identifier, purpose, consumedAt: null }).sort({ createdAt: -1 });
  if (!doc) {
    logOtpEvent(isEmail ? "EMAIL_OTP_FAILED" : "PHONE_OTP_FAILED", { identifier, purpose, reason: "NOT_FOUND" });
    return false;
  }
  if (doc.attempts >= OTP_MAX_ATTEMPTS || doc.expiresAt.getTime() < Date.now()) {
    logOtpEvent(isEmail ? "EMAIL_OTP_EXPIRED" : "PHONE_OTP_EXPIRED", { identifier, purpose });
    return false;
  }
  if (doc.codeHash !== sha256(code)) {
    doc.attempts += 1;
    await doc.save();
    logOtpEvent(isEmail ? "EMAIL_OTP_FAILED" : "PHONE_OTP_FAILED", { identifier, purpose, reason: "INVALID_CODE" });
    return false;
  }
  doc.consumedAt = new Date();
  await doc.save();
  logOtpEvent(isEmail ? "EMAIL_OTP_VERIFIED" : "PHONE_OTP_VERIFIED", { identifier, purpose });
  return true;
}

// --- Express plumbing ------------------------------------------------------

export type AuthedRequest = Request & { user?: UserDoc };

export function sessionTokenFromRequest(req: Request): string | null {
  const auth = req.header("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim() || null;
  const cookie = req.header("cookie");
  if (cookie) {
    for (const part of cookie.split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k === "goocart_session") return decodeURIComponent(rest.join("="));
    }
  }
  return null;
}

/** Populates req.user when a valid session is present; never rejects. */
export async function attachUser(req: AuthedRequest, _res: Response, next: NextFunction) {
  try {
    const token = sessionTokenFromRequest(req);
    if (token) req.user = (await userFromToken(token)) ?? undefined;
  } catch {
    /* fall through unauthenticated */
  }
  next();
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ success: false, error: { code: "AUTH_REQUIRED", message: "Sign in to continue" } });
  next();
}

export function requireRole(check: (u: { role: string }) => boolean, message: string) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ success: false, error: { code: "AUTH_REQUIRED", message: "Sign in to continue" } });
    if (!check(req.user)) return res.status(403).json({ success: false, error: { code: "FORBIDDEN", message } });
    next();
  };
}
