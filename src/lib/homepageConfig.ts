import { normalizeServiceKey } from "./serviceability.js";

export type HomepageSectionGate = {
  service?: unknown;
  visible?: unknown;
  startsAt?: Date | string | null;
  endsAt?: Date | string | null;
};

export function homepageSectionIsVisible(section: HomepageSectionGate, service: string | null, now = new Date()): boolean {
  if (section.visible === false) return false;
  const sectionService = normalizeServiceKey(section.service);
  if (sectionService && service && sectionService !== normalizeServiceKey(service)) return false;
  if (sectionService && !service) return false;
  const startsAt = section.startsAt ? new Date(section.startsAt).getTime() : Number.NEGATIVE_INFINITY;
  const endsAt = section.endsAt ? new Date(section.endsAt).getTime() : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(startsAt) && startsAt !== Number.NEGATIVE_INFINITY) return false;
  if (!Number.isFinite(endsAt) && endsAt !== Number.POSITIVE_INFINITY) return false;
  return startsAt <= now.getTime() && now.getTime() < endsAt;
}

export function homepageBuildIsSupported(build: number, minBuild: number, maxBuild?: number | null): boolean {
  return Number.isSafeInteger(build) && build >= minBuild && (maxBuild == null || build <= maxBuild);
}
