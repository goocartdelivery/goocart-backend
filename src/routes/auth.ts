import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";
import crypto from "node:crypto";
import { Restaurant, User } from "../models.js";
import {
  consumeOtp,
  createSession,
  defaultRoleForEmail,
  phoneScopeForApp,
  phoneScopeForRole,
  clearSessionCookie,
  hashPassword,
  issueOtp,
  revokeAllSessions,
  revokeSession,
  rotateSession,
  sessionTokenFromRequest,
  setSessionCookie,
  verifyPassword,
  requireAuth,
  type AuthedRequest,
} from "../lib/auth.js";
import { ok, fail, EMAIL_RE, PHONE_RE, normalizePhoneNumber } from "../lib/http.js";
import { verifyFirebaseIdToken } from "../lib/firebase.js";
import { isValidCoordinate, parseCoordinate } from "../lib/geo.js";
import { uploadVendorLogo } from "../lib/s3.js";
import { VENDOR_PERMISSIONS } from "../lib/orderState.js";
import {
  mintMsg91PhoneProof,
  retryMsg91Otp,
  sendMsg91Otp,
  verifyMsg91AccessToken,
  verifyMsg91Otp,
  verifyMsg91PhoneProof,
} from "../lib/msg91.js";

export const authRouter = Router();

// These roles may enter the Admin portal. Franchise and branch admins remain
// tenant/branch-scoped by the Admin router; they are intentionally not added
// to canAdmin(), which grants unrestricted platform-admin routing.
const ADMIN_PORTAL_ROLES = [
  "ADMIN", "SUPER_ADMIN", "OPERATIONS_ADMIN", "FINANCE_ADMIN",
  "SUPPORT_ADMIN", "MARKETING_ADMIN", "CITY_ADMIN", "FRANCHISE_ADMIN", "BRANCH_ADMIN",
];

const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;

// Real IP-based limits, on top of issueOtp()'s own per-identifier cooldown/
// window — this stops one IP from hammering the endpoint across many
// different email addresses to burn through Gmail's sending quota.
const otpRequestLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });
const otpVerifyLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 40, standardHeaders: true, legacyHeaders: false });
const passwordResetLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false });
const authAttemptLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const firebaseAuthLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const msg91AuthLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const vendorLogoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => /^image\/(jpeg|jpg|png|webp)$/i.test(file.mimetype)
    ? cb(null, true)
    : cb(new Error("Upload a JPEG, PNG, or WebP business logo.")),
});

const VENDOR_ROLES = new Set(["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"]);
type Msg91App = "customer" | "vendor" | "partner";

function parseMsg91App(raw: unknown): Msg91App {
  const value = String(raw ?? "customer").trim().toLowerCase();
  if (value === "vendor" || value === "partner" || value === "customer") return value;
  return "customer";
}

function roleAllowedForApp(role: string, app: Msg91App): boolean {
  if (app === "customer") return role === "CUSTOMER";
  if (app === "vendor") return VENDOR_ROLES.has(role);
  return role === "DELIVERY_PARTNER";
}

const publicUser = (u: any) => ({
  id: String(u._id),
  email: u.email,
  username: u.username ?? null,
  phone: u.phone ?? null,
  name: u.name,
  role: u.role,
  status: u.status,
  mustChangePassword: Boolean(u.mustChangePassword),
  // Only meaningful for Vendor App / Delivery Partner App logins; harmless
  // (and ignored) for a Customer App session.
  vendorId: u.vendorId ? String(u.vendorId) : null,
  tenantId: u.tenantId ?? null,
  branchId: u.branchId ? String(u.branchId) : null,
  assignedBranchIds: (u.assignedBranchIds ?? []).map((id: unknown) => String(id)),
  vendorPermissions: u.vendorPermissions ?? [],
  staffTitle: u.staffTitle ?? null,
  partnerApprovalStatus: u.partnerApprovalStatus ?? null,
});

async function handleSignup(req: Request, res: Response) {
  try {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const username = String(req.body?.username ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");
    const name = String(req.body?.name ?? "").trim();

    let phone: string | undefined = undefined;
    if (req.body?.phone !== undefined && String(req.body.phone).trim() !== "") {
      const norm = normalizePhoneNumber(String(req.body.phone));
      if (!norm.valid) return res.status(400).json(fail("INVALID_PHONE", norm.error));
      phone = norm.normalized;
    }

    if (!EMAIL_RE.test(email)) return res.status(400).json(fail("INVALID_EMAIL", "Enter a valid email address"));
    if (username && !USERNAME_RE.test(username)) return res.status(400).json(fail("INVALID_USERNAME", "Use 3–30 lowercase letters, numbers, dots or underscores for username"));
    if (password.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "Password must be at least 8 characters"));
    if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter your full name"));
    if (await User.exists({ email })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists"));
    if (username && (await User.exists({ username }))) return res.status(409).json(fail("USERNAME_TAKEN", "This username is already taken"));
    const role = defaultRoleForEmail(email);
    if (phone && (await User.exists({ phone, phoneScope: phoneScopeForRole(role) }))) return res.status(409).json(fail("PHONE_TAKEN", "This mobile number is already registered in this app."));

    const user = await User.create({ email, ...(username ? { username } : {}), ...(phone ? { phone } : {}), name, passwordHash: await hashPassword(password), role, status: "ACTIVE" });
    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Account created"));
  } catch (e) {
    res.status(500).json(fail("SIGNUP_FAILED", e instanceof Error ? e.message : "Signup failed"));
  }
}

async function handleLogin(req: Request, res: Response) {
  try {
    let identifier = String(req.body?.identifier ?? req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");

    if (!EMAIL_RE.test(identifier) && !USERNAME_RE.test(identifier)) {
      const norm = normalizePhoneNumber(identifier);
      if (norm.valid) identifier = norm.normalized;
    }

    const isIdentifier = EMAIL_RE.test(identifier) || PHONE_RE.test(identifier) || USERNAME_RE.test(identifier);
    if (!isIdentifier || !password) return res.status(400).json(fail("INVALID_CREDENTIALS", "Enter your email, phone or username and password"));

    const isPhone = PHONE_RE.test(identifier);
    const appValue = String(req.body?.app ?? "").trim().toLowerCase();
    const requestedRole = String(req.body?.role ?? "").trim().toUpperCase();
    // The Admin portal is a first-class login surface. It does not use a
    // phone scope (admin identities are email/username based), but it must be
    // explicit when supplied so a mobile-app credential cannot enter Admin.
    const adminApp = appValue === "admin";
    const requestedScope = appValue && !adminApp ? phoneScopeForApp(appValue) : null;
    if (appValue && !adminApp && !requestedScope) return res.status(400).json(fail("INVALID_APP", "App must be customer, vendor, partner or admin."));
    let user: any;
    if (adminApp && !isPhone) {
      // Admin identities are email/username accounts. Explicitly constrain
      // this lookup to portal roles so tenant admins cannot be lost in the
      // mobile account lookup path.
      user = await User.findOne({ email: identifier, role: { $in: ADMIN_PORTAL_ROLES } });
    } else if (isPhone && requestedScope) {
      user = await User.findOne({ phone: identifier, phoneScope: requestedScope });
    } else if (isPhone) {
      const matches = await User.find({ phone: identifier }).limit(2);
      if (matches.length > 1) return res.status(400).json(fail("APP_REQUIRED", "This number is registered in more than one app. Sign in from the correct app."));
      user = matches[0];
    } else {
      user = await User.findOne({ $or: [{ email: identifier }, { username: identifier }] });
    }
    if (user && requestedScope && user.phoneScope !== requestedScope) {
      return res.status(401).json(fail("INVALID_CREDENTIALS", "These credentials do not belong to this app."));
    }
    if (user && adminApp && !ADMIN_PORTAL_ROLES.includes(String(user.role))) {
      return res.status(401).json(fail("INVALID_CREDENTIALS", "These credentials do not belong to the Admin portal."));
    }
    if (user && adminApp && requestedRole && String(user.role) !== requestedRole) {
      return res.status(401).json(fail("INVALID_CREDENTIALS", "Incorrect email, phone, username or password"));
    }
    // Same generic message whether the account is missing or the password is
    // wrong, so the endpoint can't be used to enumerate registered emails.
    if (!user?.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
      return res.status(401).json(fail("INVALID_CREDENTIALS", "Incorrect email, phone, username or password"));
    }
    if (user.status !== "ACTIVE") return res.status(403).json(fail("ACCOUNT_DISABLED", "This account is not active"));

    // Transparently upgrade a migrated D1 PBKDF2 password after it has been
    // proven correct. No reset is required and future logins use bcrypt.
    if (user.passwordHash.startsWith("pbkdf2$")) user.passwordHash = await hashPassword(password);
    // An account can predate ADMIN_USER_EMAILS being configured. Keep the
    // configured administrator list authoritative at sign-in time so a local
    // admin does not end up in the dashboard with a CUSTOMER role and every
    // management action rejected as "Admin access required".
    if (defaultRoleForEmail(user.email) === "SUPER_ADMIN" && user.role !== "SUPER_ADMIN") {
      user.role = "SUPER_ADMIN";
    }
    user.lastLoginAt = new Date();
    await user.save();
    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Signed in"));
  } catch (e) {
    res.status(500).json(fail("LOGIN_FAILED", e instanceof Error ? e.message : "Sign in failed"));
  }
}

authRouter.post("/signup", authAttemptLimiter, handleSignup);
authRouter.post("/login", authAttemptLimiter, handleLogin);

// Vendor self-registration is multipart/form-data: ownerName, businessName,
// phone, email, password, confirmPassword, latitude, longitude,
// locationSource (GPS or MANUAL), gpsCapturedAt for GPS captures, and file
// (business logo). Manual coordinates must be supplied as exact decimal
// latitude/longitude; addresses are never geocoded.
authRouter.post("/vendor/register", authAttemptLimiter, (req, res, next) => {
  vendorLogoUpload.single("file")(req as never, res as never, (err: unknown) => {
    if (err) return res.status(400).json(fail("UPLOAD_FAILED", err instanceof Error ? err.message : "Logo upload failed"));
    next();
  });
}, async (req, res) => {
  try {
    const body = req.body ?? {};
    const ownerName = String(body.ownerName ?? "").trim();
    const businessName = String(body.businessName ?? "").trim();
    const email = String(body.email ?? "").trim().toLowerCase();
    const password = String(body.password ?? "");
    const confirmPassword = String(body.confirmPassword ?? "");
    const phoneResult = normalizePhoneNumber(String(body.phone ?? ""));
    const latitude = parseCoordinate(body.latitude);
    const longitude = parseCoordinate(body.longitude);
    const locationSource = String(body.locationSource ?? "GPS").trim().toUpperCase();
    const gpsCapturedAt = new Date(String(body.gpsCapturedAt ?? ""));
    const file = (req as Request & { file?: Express.Multer.File }).file;

    if (ownerName.length < 2) return res.status(400).json(fail("INVALID_OWNER_NAME", "Enter the owner's name."));
    if (businessName.length < 2) return res.status(400).json(fail("INVALID_BUSINESS_NAME", "Enter the business name."));
    if (!EMAIL_RE.test(email)) return res.status(400).json(fail("INVALID_EMAIL", "Enter a valid email address."));
    if (!phoneResult.valid) return res.status(400).json(fail("INVALID_PHONE", phoneResult.error));
    if (password.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "Password must be at least 8 characters."));
    if (password !== confirmPassword) return res.status(400).json(fail("PASSWORD_MISMATCH", "Password and confirmation do not match."));
    if (!file?.buffer?.length) return res.status(400).json(fail("LOGO_REQUIRED", "Upload a business logo."));
    if (latitude === null || longitude === null || !isValidCoordinate(latitude, longitude)) return res.status(400).json(fail("INVALID_LOCATION", "Enter valid decimal latitude and longitude for the business location."));
    if (locationSource !== "GPS" && locationSource !== "MANUAL") {
      return res.status(400).json(fail("INVALID_LOCATION_SOURCE", "Choose live GPS or enter exact business coordinates."));
    }
    if (locationSource === "GPS") {
      const gpsAgeMs = Date.now() - gpsCapturedAt.getTime();
      if (!Number.isFinite(gpsAgeMs) || gpsAgeMs < -30_000 || gpsAgeMs > 120_000) {
        return res.status(400).json(fail("STALE_GPS", "Capture your live GPS location again before registering."));
      }
    }
    if (await User.exists({ email })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
    if (await User.exists({ phone: phoneResult.normalized, phoneScope: "VENDOR" })) return res.status(409).json(fail("PHONE_TAKEN", "This phone number is already registered in the Vendor app."));

    const { imageUrl } = await uploadVendorLogo(file.buffer, file.mimetype);
    const slugBase = businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "vendor";
    const slug = `${slugBase}-${crypto.randomUUID().slice(0, 8)}`;
    const restaurant = await Restaurant.create({
      slug,
      name: businessName,
      imageUrl,
      latitude,
      longitude,
      locationSource,
      locationCapturedAt: locationSource === "GPS" ? gpsCapturedAt : null,
      address: "",
      area: "",
      status: "ACTIVE",
      isOpen: true,
    });
    try {
      const user = await User.create({
        name: ownerName,
        email,
        phone: phoneResult.normalized,
        passwordHash: await hashPassword(password),
        role: "VENDOR_OWNER",
        status: "ACTIVE",
        vendorId: restaurant._id,
        vendorPermissions: [...VENDOR_PERMISSIONS],
      });
      restaurant.ownerUserId = user._id as unknown as typeof restaurant.ownerUserId;
      await restaurant.save();
      const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
      setSessionCookie(res, token);
      return res.status(201).json(ok({
        user: publicUser(user),
        token,
        restaurant: { id: String(restaurant._id), name: restaurant.name, imageUrl: restaurant.imageUrl, latitude, longitude, locationSource },
      }, "Vendor account created"));
    } catch (error) {
      await Restaurant.deleteOne({ _id: restaurant._id });
      throw error;
    }
  } catch (e) {
    if ((e as any)?.code === 11000) return res.status(409).json(fail("ACCOUNT_EXISTS", "An account with this email or phone already exists."));
    res.status(500).json(fail("VENDOR_REGISTRATION_FAILED", e instanceof Error ? e.message : "Could not create vendor account"));
  }
});

authRouter.post("/otp/request", otpRequestLimiter, async (req, res) => {
  try {
    let identifier = String(req.body?.identifier ?? "").trim().toLowerCase();
    const purpose = String(req.body?.purpose ?? "");
    if (purpose !== "SIGNUP" && purpose !== "LOGIN") return res.status(400).json(fail("INVALID_PURPOSE", "Invalid OTP purpose"));
    const app = String(req.body?.app ?? "customer").trim();
    const phoneScope = phoneScopeForApp(app);
    if (!phoneScope) return res.status(400).json(fail("INVALID_APP", "App must be customer, vendor or partner."));
    if (purpose === "SIGNUP" && phoneScope !== "CUSTOMER") return res.status(403).json(fail("SIGNUP_DISABLED", "Vendor and partner accounts must be created through their approved registration flow."));

    const isEmail = EMAIL_RE.test(identifier);
    if (!isEmail) {
      const norm = normalizePhoneNumber(identifier);
      if (!norm.valid) return res.status(400).json(fail("INVALID_IDENTIFIER", norm.error));
      identifier = norm.normalized;
    }

    const existing = await User.findOne(isEmail ? { email: identifier } : { phone: identifier, phoneScope }).lean();
    if (isEmail && existing && existing.phoneScope !== phoneScope) return res.status(404).json(fail("ACCOUNT_NOT_FOUND", "No account found in this app."));
    if (purpose === "SIGNUP" && existing) return res.status(409).json(fail("ACCOUNT_EXISTS", "An account already exists — sign in instead"));
    if (purpose === "LOGIN" && !existing) return res.status(404).json(fail("ACCOUNT_NOT_FOUND", "No account found — sign up instead"));

    const result = await issueOtp(identifier, purpose);
    if (!result.ok) return res.status(429).json(fail(result.code, result.message));

    // Never claim delivery that did not happen. In development the code is in
    // the server log; the client shows that instead of a false success.
    res.json(
      ok(
        { identifier, delivered: result.delivered },
        result.delivered ? "Verification code sent" : `${result.reason ?? "Code not delivered"} — check the server log for the code`,
      ),
    );
  } catch (e) {
    res.status(500).json(fail("OTP_REQUEST_FAILED", e instanceof Error ? e.message : "Could not send code"));
  }
});

authRouter.post("/otp/verify", otpVerifyLimiter, async (req, res) => {
  try {
    let identifier = String(req.body?.identifier ?? "").trim().toLowerCase();
    const purpose = String(req.body?.purpose ?? "");
    const app = String(req.body?.app ?? "customer").trim();
    const phoneScope = phoneScopeForApp(app);
    if (!phoneScope) return res.status(400).json(fail("INVALID_APP", "App must be customer, vendor or partner."));
    if (purpose === "SIGNUP" && phoneScope !== "CUSTOMER") return res.status(403).json(fail("SIGNUP_DISABLED", "Vendor and partner accounts must be created through their approved registration flow."));
    const code = String(req.body?.code ?? "").trim();
    const name = String(req.body?.name ?? "").trim();

    const isEmail = EMAIL_RE.test(identifier);
    if (!isEmail) {
      const norm = normalizePhoneNumber(identifier);
      if (norm.valid) identifier = norm.normalized;
    }

    if (!/^[0-9]{6}$/.test(code)) return res.status(400).json(fail("INVALID_CODE", "Enter the 6-digit code"));
    if (!(await consumeOtp(identifier, purpose, code))) return res.status(401).json(fail("INVALID_OTP", "That code is incorrect or has expired"));

    let user: any = await User.findOne(isEmail ? { email: identifier } : { phone: identifier, phoneScope });
    if (isEmail && user && user.phoneScope !== phoneScope) {
      if (purpose === "SIGNUP") return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
      user = null;
    }

    if (purpose === "SIGNUP") {
      if (user) return res.status(409).json(fail("ACCOUNT_EXISTS", "An account already exists — sign in instead"));
      if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter your full name"));
      user = await User.create({
        email: isEmail ? identifier : `pending-${Date.now()}@goocart.local`,
        ...(!isEmail ? { phone: identifier } : {}),
        name,
        role: isEmail ? defaultRoleForEmail(identifier) : "CUSTOMER",
        status: "ACTIVE",
        [isEmail ? "emailVerifiedAt" : "phoneVerifiedAt"]: new Date(),
      });
    } else {
      if (!user) return res.status(404).json(fail("ACCOUNT_NOT_FOUND", "No account found — sign up instead"));
      if (user.status !== "ACTIVE") return res.status(403).json(fail("ACCOUNT_DISABLED", "This account is not active"));
      user.lastLoginAt = new Date();
      await user.save();
    }

    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Signed in"));
  } catch (e) {
    res.status(500).json(fail("OTP_VERIFY_FAILED", e instanceof Error ? e.message : "Could not verify code"));
  }
});

// --- Password reset (email OTP) --------------------------------------------
// Deliberately its own purpose ("PASSWORD_RESET") and its own pair of
// routes, distinct from /otp/request+/otp/verify — a reset code must never
// be usable to sign in, and a login/signup code must never be usable to
// change a password. Kept as separate purpose values inside the same
// issueOtp()/consumeOtp() machinery rather than a parallel implementation.

authRouter.post("/password/reset-request", passwordResetLimiter, async (req, res) => {
  try {
    let identifier = String(req.body?.identifier ?? "").trim().toLowerCase();
    const isEmail = EMAIL_RE.test(identifier);
    if (!isEmail) {
      const norm = normalizePhoneNumber(identifier);
      if (norm.valid) identifier = norm.normalized;
    }

    if (!isEmail && !PHONE_RE.test(identifier)) {
      return res.status(400).json(fail("INVALID_IDENTIFIER", "Enter a valid email or phone number"));
    }

    const phoneScope = phoneScopeForApp(String(req.body?.app ?? "customer").trim());
    if (!isEmail && !phoneScope) return res.status(400).json(fail("INVALID_APP", "App must be customer, vendor or partner."));
    const existing: any = await User.findOne(isEmail ? { email: identifier } : { phone: identifier, phoneScope }).lean();
    // Same response whether or not the account exists (and whether it's
    // active) so this endpoint can't be used to enumerate registered
    // accounts or find out which ones are disabled.
    if (existing && existing.status === "ACTIVE" && (isEmail ? existing.phoneScope === phoneScope : true)) {
      const result = await issueOtp(identifier, "PASSWORD_RESET");
      if (!result.ok) return res.status(429).json(fail(result.code, result.message));
    }
    res.json(ok({ identifier }, "If that account exists, a reset code has been sent."));
  } catch (e) {
    res.status(500).json(fail("PASSWORD_RESET_REQUEST_FAILED", e instanceof Error ? e.message : "Could not process this request"));
  }
});

authRouter.post("/password/reset-confirm", passwordResetLimiter, async (req, res) => {
  try {
    let identifier = String(req.body?.identifier ?? "").trim().toLowerCase();
    const code = String(req.body?.code ?? "").trim();
    const newPassword = String(req.body?.newPassword ?? "");

    const isEmail = EMAIL_RE.test(identifier);
    if (!isEmail) {
      const norm = normalizePhoneNumber(identifier);
      if (norm.valid) identifier = norm.normalized;
    }

    if (!/^[0-9]{6}$/.test(code)) return res.status(400).json(fail("INVALID_CODE", "Enter the 6-digit code"));
    if (newPassword.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "Password must be at least 8 characters"));
    if (!(await consumeOtp(identifier, "PASSWORD_RESET", code))) return res.status(401).json(fail("INVALID_OTP", "That code is incorrect or has expired"));

    const phoneScope = phoneScopeForApp(String(req.body?.app ?? "customer").trim());
    if (!isEmail && !phoneScope) return res.status(400).json(fail("INVALID_APP", "App must be customer, vendor or partner."));
    const user: any = await User.findOne(isEmail ? { email: identifier } : { phone: identifier, phoneScope });
    if (!user) return res.status(404).json(fail("ACCOUNT_NOT_FOUND", "No account found for this identifier"));
    if (isEmail && user.phoneScope !== phoneScope) return res.status(404).json(fail("ACCOUNT_NOT_FOUND", "No account found in this app."));
    if (user.status !== "ACTIVE") return res.status(403).json(fail("ACCOUNT_DISABLED", "This account is not active"));

    user.passwordHash = await hashPassword(newPassword);
    user.mustChangePassword = false;
    await user.save();
    // A stolen session should not survive its owner resetting the password.
    await revokeAllSessions(user._id);

    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Password updated"));
  } catch (e) {
    res.status(500).json(fail("PASSWORD_RESET_FAILED", e instanceof Error ? e.message : "Could not reset your password"));
  }
});

/** Authenticated password change — used for first-login temp password replacement. */
authRouter.post("/password/change", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword ?? "");
    const newPassword = String(req.body?.newPassword ?? "");
    if (newPassword.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "Password must be at least 8 characters"));
    if (newPassword === currentPassword) return res.status(400).json(fail("SAME_PASSWORD", "Choose a new password that is different from the temporary one."));

    const user: any = await User.findById(req.user!._id);
    if (!user?.passwordHash) return res.status(400).json(fail("NO_PASSWORD", "This account has no password set."));
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      return res.status(401).json(fail("INVALID_PASSWORD", "Current password is incorrect."));
    }

    user.passwordHash = await hashPassword(newPassword);
    user.mustChangePassword = false;
    await user.save();
    await revokeAllSessions(user._id);
    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Password updated"));
  } catch (e) {
    res.status(500).json(fail("PASSWORD_CHANGE_FAILED", e instanceof Error ? e.message : "Could not change password"));
  }
});


// --- Firebase Phone Authentication ----------------------------------------
// The mobile client verifies the user's phone number directly through
// Firebase Phone Auth, then exchanges the Firebase ID token for a Goocart
// session.  Identity comes from the cryptographically verified token —
// never from the request body.

authRouter.post("/firebase", firebaseAuthLimiter, async (req, res) => {
  try {
    const authHeader = req.header("authorization");
    if (!authHeader?.toLowerCase().startsWith("bearer ")) {
      return res.status(401).json(fail("MISSING_TOKEN", "Provide a Firebase ID token in the Authorization header"));
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      return res.status(401).json(fail("MISSING_TOKEN", "Provide a Firebase ID token in the Authorization header"));
    }

    let verified;
    try {
      verified = await verifyFirebaseIdToken(idToken);
    } catch (e: any) {
      const msg = e?.code === "auth/id-token-expired"
        ? "Your session has expired — please sign in again"
        : "Could not verify your identity";
      return res.status(401).json(fail("INVALID_TOKEN", msg));
    }

    // Normalise the Firebase-verified phone to match the format stored in
    // the database.  Firebase always provides E.164 but our normaliser adds
    // the +91 prefix for bare Indian numbers.
    const norm = normalizePhoneNumber(verified.phone);
    const phone = norm.valid ? norm.normalized : verified.phone;

    // 1. Try firebaseUid (fast path for returning users)
    let user: any = await User.findOne({ firebaseUid: verified.uid, phoneScope: "CUSTOMER" });

    // 2. Fall back to phone lookup (first Firebase login for existing user)
    if (!user) {
      user = await User.findOne({ phone, phoneScope: "CUSTOMER" });
      if (user) {
        // Bind this Firebase identity to the Goocart account for future
        // logins.  Guard against the (unlikely) race where another account
        // already claimed this UID.
        const existing = await User.findOne({ firebaseUid: verified.uid });
        if (existing && String(existing._id) !== String(user._id)) {
          return res.status(409).json(fail("UID_CONFLICT", "This Firebase account is already linked to another Goocart user"));
        }
        user.firebaseUid = verified.uid;
        user.phoneVerifiedAt = user.phoneVerifiedAt ?? new Date();
        user.lastLoginAt = new Date();
        await user.save();
      }
    }

    // 3. No existing Goocart account — tell the client to collect a name
    if (!user) {
      return res.json(ok({ newUser: true, phone, firebaseUid: verified.uid }, "Complete your profile to continue"));
    }

    // 4. Account status check
    if (user.status !== "ACTIVE") {
      return res.status(403).json(fail("ACCOUNT_DISABLED", "This account is not active"));
    }

    // 5. Issue session (same as existing login flow)
    user.lastLoginAt = new Date();
    await user.save();
    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Signed in"));
  } catch (e) {
    res.status(500).json(fail("FIREBASE_AUTH_FAILED", e instanceof Error ? e.message : "Authentication failed"));
  }
});

authRouter.post("/firebase/register", firebaseAuthLimiter, async (req, res) => {
  try {
    const authHeader = req.header("authorization");
    if (!authHeader?.toLowerCase().startsWith("bearer ")) {
      return res.status(401).json(fail("MISSING_TOKEN", "Provide a Firebase ID token in the Authorization header"));
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      return res.status(401).json(fail("MISSING_TOKEN", "Provide a Firebase ID token in the Authorization header"));
    }

    let verified;
    try {
      verified = await verifyFirebaseIdToken(idToken);
    } catch (e: any) {
      const msg = e?.code === "auth/id-token-expired"
        ? "Your session has expired — please sign in again"
        : "Could not verify your identity";
      return res.status(401).json(fail("INVALID_TOKEN", msg));
    }

    const name = String(req.body?.name ?? "").trim();
    if (name.length < 2) {
      return res.status(400).json(fail("INVALID_NAME", "Enter your full name"));
    }

    const norm = normalizePhoneNumber(verified.phone);
    const phone = norm.valid ? norm.normalized : verified.phone;

    // Prevent duplicate accounts
    const existingByUid = await User.findOne({ firebaseUid: verified.uid });
    if (existingByUid) {
      return res.status(409).json(fail("ACCOUNT_EXISTS", "An account already exists — sign in instead"));
    }
    const existingByPhone = await User.findOne({ phone, phoneScope: "CUSTOMER" });
    if (existingByPhone) {
      return res.status(409).json(fail("PHONE_TAKEN", "An account with this mobile number already exists"));
    }

    const user = await User.create({
      // Firebase-authed users don't have an email at signup — use a
      // placeholder that is unique and clearly marked as pending.
      email: `firebase-${verified.uid}@goocart.local`,
      phone,
      name,
      firebaseUid: verified.uid,
      role: "CUSTOMER",
      status: "ACTIVE",
      phoneVerifiedAt: new Date(),
    });

    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Account created"));
  } catch (e: any) {
    // Mongoose duplicate-key error for firebaseUid or phone
    if (e?.code === 11000) {
      return res.status(409).json(fail("ACCOUNT_EXISTS", "An account already exists — sign in instead"));
    }
    res.status(500).json(fail("REGISTRATION_FAILED", e instanceof Error ? e.message : "Registration failed"));
  }
});


// --- MSG91 Phone OTP (classic API, server-proxied) -------------------------
// Clients never hold MSG91 credentials. Send/verify go through MSG91's classic
// OTP API with the server authkey. Customer apps may create accounts; vendor
// and partner apps only sign in existing admin-provisioned accounts.
// Widget verifyAccessToken remains on POST /msg91 for SDK-based clients.

authRouter.post("/msg91/send", msg91AuthLimiter, async (req, res) => {
  try {
    const norm = normalizePhoneNumber(String(req.body?.phone ?? req.body?.identifier ?? ""));
    if (!norm.valid) return res.status(400).json(fail("INVALID_PHONE", norm.error));

    const { reqId } = await sendMsg91Otp(norm.normalized);
    res.json(ok({ reqId, phone: norm.normalized }, "Verification code sent"));
  } catch (e) {
    const message = e instanceof Error ? e.message : "Could not send code";
    if (/MSG91_AUTH_KEY is not configured/.test(message)) {
      return res.status(503).json(fail("MSG91_NOT_CONFIGURED", "Phone OTP is not configured on the server"));
    }
    res.status(502).json(fail("MSG91_SEND_FAILED", message));
  }
});

authRouter.post("/msg91/retry", msg91AuthLimiter, async (req, res) => {
  try {
    const reqId = String(req.body?.reqId ?? "").trim();
    if (!reqId) return res.status(400).json(fail("INVALID_REQ_ID", "Missing OTP request id"));
    await retryMsg91Otp(reqId);
    res.json(ok({ reqId }, "Verification code resent"));
  } catch (e) {
    const message = e instanceof Error ? e.message : "Could not resend code";
    if (/MSG91_AUTH_KEY is not configured/.test(message)) {
      return res.status(503).json(fail("MSG91_NOT_CONFIGURED", "Phone OTP is not configured on the server"));
    }
    res.status(502).json(fail("MSG91_RETRY_FAILED", message));
  }
});

authRouter.post("/msg91/verify", msg91AuthLimiter, async (req, res) => {
  try {
    const otp = String(req.body?.otp ?? req.body?.code ?? "").trim();
    const app = parseMsg91App(req.body?.app);
    const name = String(req.body?.name ?? "").trim();
    const phoneNorm = normalizePhoneNumber(String(req.body?.phone ?? req.body?.identifier ?? ""));
    if (!phoneNorm.valid) return res.status(400).json(fail("INVALID_PHONE", phoneNorm.error));
    if (!/^[0-9]{4,8}$/.test(otp)) return res.status(400).json(fail("INVALID_CODE", "Enter the verification code"));

    await verifyMsg91Otp(phoneNorm.normalized, otp);
    const phone = phoneNorm.normalized;

    const phoneScope = phoneScopeForApp(app)!;
    let user: any = await User.findOne({ phone, phoneScope });

    if (!user) {
      if (app !== "customer") {
        return res.status(404).json(fail("ACCOUNT_NOT_FOUND", "No account found for this mobile number. Ask your admin to set up your account."));
      }
      // New customer — either create now (name provided) or ask the client for a name.
      if (name.length >= 2) {
        user = await User.create({
          email: `msg91-${phone.replace(/\D/g, "")}@goocart.local`,
          phone,
          name,
          role: "CUSTOMER",
          status: "ACTIVE",
          phoneVerifiedAt: new Date(),
        });
      } else {
        const accessToken = mintMsg91PhoneProof(phone);
        return res.json(ok({ newUser: true, phone, accessToken }, "Complete your profile to continue"));
      }
    }

    if (user.status !== "ACTIVE") {
      return res.status(403).json(fail("ACCOUNT_DISABLED", "This account is not active"));
    }
    if (!roleAllowedForApp(String(user.role), app)) {
      const hint =
        app === "vendor"
          ? "This account doesn't have Vendor access."
          : app === "partner"
            ? "This app is for delivery partners."
            : "This account cannot sign in to the customer app.";
      return res.status(403).json(fail("WRONG_ROLE", hint));
    }

    user.phoneVerifiedAt = user.phoneVerifiedAt ?? new Date();
    user.lastLoginAt = new Date();
    await user.save();

    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Signed in"));
  } catch (e) {
    const message = e instanceof Error ? e.message : "Could not verify code";
    if (/MSG91_AUTH_KEY is not configured/.test(message)) {
      return res.status(503).json(fail("MSG91_NOT_CONFIGURED", "Phone OTP is not configured on the server"));
    }
    if (e instanceof Error && (e as any).code === 11000) {
      return res.status(409).json(fail("ACCOUNT_EXISTS", "An account already exists — sign in instead"));
    }
    res.status(401).json(fail("MSG91_VERIFY_FAILED", message));
  }
});

authRouter.post("/msg91/register", msg91AuthLimiter, async (req, res) => {
  try {
    const authHeader = req.header("authorization");
    const bodyToken = String(req.body?.accessToken ?? req.body?.["access-token"] ?? "").trim();
    const accessToken = authHeader?.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : bodyToken;
    if (!accessToken) {
      return res.status(401).json(fail("MISSING_TOKEN", "Provide the phone verification token"));
    }

    const name = String(req.body?.name ?? "").trim();
    if (name.length < 2) {
      return res.status(400).json(fail("INVALID_NAME", "Enter your full name"));
    }

    // Prefer our short-lived phone proof from classic OTP verify; fall back to
    // MSG91 widget access-token verification for SDK clients.
    let phone: string;
    try {
      phone = verifyMsg91PhoneProof(accessToken);
    } catch {
      const verified = await verifyMsg91AccessToken(accessToken);
      if (!verified.phone) {
        return res.status(400).json(fail("INVALID_IDENTIFIER", "OTP must be verified with a mobile number"));
      }
      const norm = normalizePhoneNumber(verified.phone);
      phone = norm.valid ? norm.normalized : verified.phone;
    }

    if (await User.findOne({ phone, phoneScope: "CUSTOMER" })) {
      return res.status(409).json(fail("PHONE_TAKEN", "An account with this mobile number already exists"));
    }

    const user = await User.create({
      email: `msg91-${phone.replace(/\D/g, "")}@goocart.local`,
      phone,
      name,
      role: "CUSTOMER",
      status: "ACTIVE",
      phoneVerifiedAt: new Date(),
    });

    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Account created"));
  } catch (e: any) {
    if (e?.code === 11000) {
      return res.status(409).json(fail("ACCOUNT_EXISTS", "An account already exists — sign in instead"));
    }
    const message = e instanceof Error ? e.message : "Registration failed";
    if (/MSG91_AUTH_KEY is not configured/.test(message)) {
      return res.status(503).json(fail("MSG91_NOT_CONFIGURED", "Phone OTP is not configured on the server"));
    }
    res.status(401).json(fail("MSG91_REGISTER_FAILED", message));
  }
});

// Exchange a client-obtained MSG91 widget access-token for a Goocart session
// (used when the app verifies OTP through the MSG91 widget SDK directly).
authRouter.post("/msg91", msg91AuthLimiter, async (req, res) => {
  try {
    const authHeader = req.header("authorization");
    const bodyToken = String(req.body?.accessToken ?? req.body?.["access-token"] ?? "").trim();
    const accessToken = authHeader?.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : bodyToken;
    if (!accessToken) {
      return res.status(401).json(fail("MISSING_TOKEN", "Provide the MSG91 access token"));
    }

    const app = parseMsg91App(req.body?.app);
    const name = String(req.body?.name ?? "").trim();

    const verified = await verifyMsg91AccessToken(accessToken);
    if (!verified.phone) {
      return res.status(400).json(fail("INVALID_IDENTIFIER", "OTP must be verified with a mobile number"));
    }

    const norm = normalizePhoneNumber(verified.phone);
    const phone = norm.valid ? norm.normalized : verified.phone;

    const phoneScope = phoneScopeForApp(app)!;
    let user: any = await User.findOne({ phone, phoneScope });
    if (!user) {
      if (app !== "customer") {
        return res.status(404).json(fail("ACCOUNT_NOT_FOUND", "No account found for this mobile number. Ask your admin to set up your account."));
      }
      if (name.length >= 2) {
        user = await User.create({
          email: `msg91-${phone.replace(/\D/g, "")}@goocart.local`,
          phone,
          name,
          role: "CUSTOMER",
          status: "ACTIVE",
          phoneVerifiedAt: new Date(),
        });
      } else {
        return res.json(ok({ newUser: true, phone, accessToken: mintMsg91PhoneProof(phone) }, "Complete your profile to continue"));
      }
    }

    if (user.status !== "ACTIVE") {
      return res.status(403).json(fail("ACCOUNT_DISABLED", "This account is not active"));
    }
    if (!roleAllowedForApp(String(user.role), app)) {
      return res.status(403).json(fail("WRONG_ROLE", "This account cannot sign in to this app."));
    }

    user.phoneVerifiedAt = user.phoneVerifiedAt ?? new Date();
    user.lastLoginAt = new Date();
    await user.save();

    const token = await createSession(user._id, { ip: req.ip, userAgent: req.header("user-agent") });
    setSessionCookie(res, token);
    res.json(ok({ user: publicUser(user), token }, "Signed in"));
  } catch (e) {
    const message = e instanceof Error ? e.message : "Authentication failed";
    if (/MSG91_AUTH_KEY is not configured/.test(message)) {
      return res.status(503).json(fail("MSG91_NOT_CONFIGURED", "Phone OTP is not configured on the server"));
    }
    res.status(401).json(fail("MSG91_AUTH_FAILED", message));
  }
});

// The mobile client uses a single token endpoint with a `mode` discriminator
// rather than separate /signup and /login paths. Kept as a thin adapter so the
// app needs no changes when the backend moved from D1 to MongoDB.
authRouter.post("/token", async (req, res) => {
  const mode = String(req.body?.mode ?? "");
  if (mode === "signup") return handleSignup(req, res);
  if (mode === "login") return handleLogin(req, res);
  res.status(400).json(fail("INVALID_MODE", "mode must be 'signup' or 'login'"));
});

authRouter.get("/me", requireAuth, (req: AuthedRequest, res) => res.json(ok({ user: publicUser(req.user) })));

authRouter.post("/logout", async (req, res) => {
  const token = sessionTokenFromRequest(req);
  if (token) await revokeSession(token);
  clearSessionCookie(res);
  res.json(ok(null, "Signed out"));
});

authRouter.post("/refresh", requireAuth, async (req: AuthedRequest, res) => {
  const currentToken = sessionTokenFromRequest(req);
  if (!currentToken) return res.status(401).json(fail("SESSION_REQUIRED", "A current session is required to refresh."));
  try {
    const token = await rotateSession(currentToken, req.user!._id, { ip: req.ip, userAgent: req.header("user-agent") });
    if (!token) {
      clearSessionCookie(res);
      return res.status(401).json(fail("SESSION_REVOKED", "This session has already expired or been refreshed."));
    }
    setSessionCookie(res, token);
    res.json(ok({ token, user: publicUser(req.user) }, "Session refreshed"));
  } catch (e) { res.status(500).json(fail("SESSION_REFRESH_FAILED", e instanceof Error ? e.message : "Could not refresh session")); }
});
