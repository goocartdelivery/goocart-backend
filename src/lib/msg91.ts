/**
 * MSG91 OTP helpers (server-side).
 *
 * Primary path uses the classic OTP API (authkey only) because MSG91 widgets
 * with "Mobile Integration" enabled reject server/web sendOtp calls with
 * "Web requests are not allowed for this widget."
 *
 * After a successful classic verify for a brand-new customer, we mint a short
 * phone-proof token so /msg91/register can create the account without asking
 * MSG91 again. Widget verifyAccessToken remains available for SDK clients.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

const MSG91_OTP_BASE = "https://control.msg91.com/api/v5/otp";
const MSG91_WIDGET_BASE = "https://control.msg91.com/api/v5/widget";
const PHONE_PROOF_TTL_MS = 10 * 60_000;

type Msg91Envelope = {
  type?: string;
  message?: string;
  request_id?: string;
  code?: string | number;
  hasError?: boolean;
  status?: string;
};

function authKey(): string {
  const key = process.env.MSG91_AUTH_KEY?.trim();
  if (!key) {
    throw new Error("MSG91_AUTH_KEY is not configured");
  }
  return key;
}

function optionalTemplateId(): string | undefined {
  const id = process.env.MSG91_TEMPLATE_ID?.trim();
  return id || undefined;
}

/** MSG91 classic OTP expects digits with country code, no "+". */
export function toMsg91Identifier(e164Phone: string): string {
  return e164Phone.replace(/\D/g, "");
}

function assertMsg91Ok(json: Msg91Envelope, httpStatus: number, fallback: string): void {
  if (json.type === "error" || json.hasError === true || json.status === "fail" || String(json.code) === "201" || httpStatus >= 400) {
    const reason =
      typeof json.message === "string" && json.message
        ? json.message
        : typeof json.request_id === "string" && json.type !== "success"
          ? json.request_id
          : fallback;
    const err = new Error(reason) as Error & { code?: string };
    err.code = String(json.code ?? "MSG91_ERROR");
    throw err;
  }
}

async function readJson(response: Response): Promise<Msg91Envelope> {
  try {
    return (await response.json()) as Msg91Envelope;
  } catch {
    throw new Error(`MSG91 returned a non-JSON response (HTTP ${response.status})`);
  }
}

/**
 * Sends an OTP via MSG91 classic OTP API. Returns request_id for retry.
 */
export async function sendMsg91Otp(e164Phone: string): Promise<{ reqId: string }> {
  const mobile = toMsg91Identifier(e164Phone);
  const url = new URL(MSG91_OTP_BASE);
  url.searchParams.set("mobile", mobile);
  url.searchParams.set("otp_length", "6");
  url.searchParams.set("otp_expiry", "5");
  url.searchParams.set("realTimeResponse", "true");
  const templateId = optionalTemplateId();
  if (templateId) url.searchParams.set("template_id", templateId);

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      authkey: authKey(),
    },
  });
  const json = await readJson(response);
  assertMsg91Ok(json, response.status, `MSG91 send failed (HTTP ${response.status})`);

  const reqId = String(json.request_id ?? json.message ?? "").trim();
  if (!reqId) throw new Error("MSG91 did not return a request id");
  return { reqId };
}

/**
 * Retries OTP delivery (SMS) for an earlier send request.
 */
export async function retryMsg91Otp(reqId: string): Promise<void> {
  const url = new URL(`${MSG91_OTP_BASE}/retry`);
  url.searchParams.set("request_id", reqId);
  url.searchParams.set("retrytype", "text");

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      authkey: authKey(),
    },
  });
  const json = await readJson(response);
  assertMsg91Ok(json, response.status, `MSG91 retry failed (HTTP ${response.status})`);
}

/**
 * Verifies an OTP against the phone number that received it (classic API).
 */
export async function verifyMsg91Otp(e164Phone: string, otp: string): Promise<{ phone: string }> {
  const mobile = toMsg91Identifier(e164Phone);
  const url = new URL(`${MSG91_OTP_BASE}/verify`);
  url.searchParams.set("mobile", mobile);
  url.searchParams.set("otp", otp);

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      authkey: authKey(),
    },
  });
  const json = await readJson(response);
  assertMsg91Ok(json, response.status, "That code is incorrect or has expired");
  return { phone: e164Phone };
}

function proofSecret(): string {
  return process.env.JWT_SECRET?.trim() || authKey();
}

/** Short-lived proof that this phone completed MSG91 OTP (for profile completion). */
export function mintMsg91PhoneProof(e164Phone: string): string {
  const payload = Buffer.from(
    JSON.stringify({ phone: e164Phone, exp: Date.now() + PHONE_PROOF_TTL_MS }),
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", proofSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyMsg91PhoneProof(token: string): string {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) throw new Error("Invalid phone verification token");
  const expected = createHmac("sha256", proofSecret()).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error("Invalid phone verification token");
  }
  let parsed: { phone?: string; exp?: number };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { phone?: string; exp?: number };
  } catch {
    throw new Error("Invalid phone verification token");
  }
  if (!parsed.phone || typeof parsed.exp !== "number" || parsed.exp < Date.now()) {
    throw new Error("Phone verification expired. Please request a new code.");
  }
  return parsed.phone;
}

export type VerifiedMsg91Identity = {
  /** Normalized E.164 when the identifier is a phone; otherwise the raw identifier. */
  identifier: string;
  phone: string | null;
};

/**
 * Validates a JWT access-token issued by the MSG91 OTP widget and returns the
 * verified identifier (phone or email). Used when a client SDK verifies OTP.
 */
export async function verifyMsg91AccessToken(accessToken: string): Promise<VerifiedMsg91Identity> {
  const response = await fetch(`${MSG91_WIDGET_BASE}/verifyAccessToken`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      authkey: authKey(),
      "access-token": accessToken,
    }),
  });

  const json = await readJson(response);
  assertMsg91Ok(json, response.status, "Could not verify OTP access token");
  if (json.type !== "success") {
    throw new Error(typeof json.message === "string" ? json.message : "Could not verify OTP access token");
  }

  const raw = String(json.message ?? "").trim();
  if (!raw) throw new Error("MSG91 access token did not include an identifier");

  const digits = raw.replace(/\D/g, "");
  if (/^\d{10,15}$/.test(digits)) {
    const e164 = raw.startsWith("+") ? raw : `+${digits}`;
    return { identifier: e164, phone: e164 };
  }

  return { identifier: raw.toLowerCase(), phone: null };
}
