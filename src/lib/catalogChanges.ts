import { CatalogChange } from "../models.js";

/**
 * Persist a catalog tombstone before returning a successful delete response.
 * The source document may already be gone when a mobile client asks for its
 * next delta, so the deletion must live in its own durable collection.
 */
export async function recordCatalogDeletion(input: {
  tenantId?: unknown;
  branchId?: unknown;
  service?: unknown;
  collection: string;
  recordId: unknown;
}): Promise<void> {
  const rawService = String(input.service ?? "").trim().toUpperCase();
  const service = ({ FOOD: "Food", GROCERY: "Grocery", VEGETABLES: "Vegetables", MART: "Mart", MEDICINE: "Medicine", MEAT: "Meat" } as Record<string, string>)[rawService] ?? String(input.service ?? "").trim();
  const tenantId = input.tenantId ? String(input.tenantId) : null;
  if (!service || !input.recordId) return;
  await CatalogChange.create({
    tenantId,
    branchId: input.branchId || null,
    service,
    collectionName: input.collection,
    recordId: input.recordId,
    event: "DELETED",
    occurredAt: new Date(),
  });
}
