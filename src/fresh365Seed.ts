import "dotenv/config";
import { connectDb, disconnectDb } from "./lib/db.js";
import { Fresh365PlanVersion, Tenant } from "./models.js";

const tenantId = String(process.env.FRESH365_TENANT_ID ?? "").trim().toLowerCase();
if (!tenantId) throw new Error("Set FRESH365_TENANT_ID before running the Fresh365 seed.");

await connectDb();
try {
  const tenant = await Tenant.findOne({ tenantId, status: "ACTIVE" }).lean();
  if (!tenant) throw new Error(`Active tenant not found: ${tenantId}`);
  const prices: Record<string, Record<string, number>> = { GOLD: { DUO: 99900, FAMILY: 199900, PLUS: 299900, GRAND: 399900 }, PLATINUM: { DUO: 159900, FAMILY: 319900, PLUS: 479900, GRAND: 639900 } };
  const limits: Record<string, number> = { DUO: 2, FAMILY: 4, PLUS: 6, GRAND: 8 };
  for (const tier of ["GOLD", "PLATINUM"] as const) for (const pkg of ["DUO", "FAMILY", "PLUS", "GRAND"] as const) {
    const code = `FRESH365_${tier}_${pkg}`;
    const exists = await Fresh365PlanVersion.exists({ tenantId, code, lifecycle: "PUBLISHED" });
    if (exists) continue;
    const previous: any = await Fresh365PlanVersion.findOne({ tenantId, code }).sort({ version: -1 }).lean();
    await Fresh365PlanVersion.create({ tenantId, code, package: pkg, tier, memberLimit: limits[pkg], pricePaise: prices[tier][pkg], validityDays: 28, version: Number(previous?.version ?? 0) + 1, lifecycle: "PUBLISHED", active: true, publishedAt: new Date(), benefits: { source: "fresh365-defaults-v1" } });
  }
  console.log(`Fresh365 defaults seeded for ${tenantId}. No delivery hub coordinates were created.`);
} finally { await disconnectDb(); }
