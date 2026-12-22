import { createHmac, timingSafeEqual } from "node:crypto";

const TTL_MS = 2 * 60 * 1000;

export type ServiceabilityProof = {
  branchId: string;
  tenantId: string;
  service: string;
  expiresAt: number;
};

function secret(): string {
  const value = process.env.JWT_SECRET?.trim();
  if (!value) throw new Error("Serviceability proof signing is unavailable");
  return value;
}

function signature(payload: string): Buffer {
  return createHmac("sha256", secret()).update(payload).digest();
}

export function mintServiceabilityProof(branchId: string, tenantId: string, service: string): string {
  const payload = Buffer.from(JSON.stringify({ branchId, tenantId, service, expiresAt: Date.now() + TTL_MS }), "utf8").toString("base64url");
  return `${payload}.${signature(payload).toString("base64url")}`;
}

export function verifyServiceabilityProof(token: string): ServiceabilityProof | null {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const expected = signature(parts[0]);
    const received = Buffer.from(parts[1], "base64url");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
    const proof = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Partial<ServiceabilityProof>;
    if (typeof proof.branchId !== "string" || typeof proof.tenantId !== "string" ||
      typeof proof.service !== "string" || typeof proof.expiresAt !== "number" ||
      proof.expiresAt <= Date.now() || proof.expiresAt > Date.now() + TTL_MS) return null;
    return proof as ServiceabilityProof;
  } catch {
    return null;
  }
}
