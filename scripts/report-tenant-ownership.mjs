import "dotenv/config";
import mongoose from "mongoose";
import * as models from "../dist/models.js";

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("MONGODB_URI is required. The report makes no database changes.");
  process.exit(1);
}

const tenantModels = Object.entries(models)
  .filter(([, model]) => model?.schema?.path?.("tenantId") && model?.collection?.collectionName)
  .map(([name, model]) => ({ name, model }));
const branchModel = models.Branch;

try {
  await mongoose.connect(uri, {
    ...(process.env.MONGODB_DB ? { dbName: process.env.MONGODB_DB } : {}),
    readPreference: "secondaryPreferred",
    serverSelectionTimeoutMS: 15000,
  });

  const report = {
    generatedAt: new Date().toISOString(),
    database: mongoose.connection.name,
    mode: "READ_ONLY_DRY_RUN",
    note: "Null or missing ownership can be legacy or intentionally global. This report does not infer ownership or modify records.",
    collections: [],
  };

  const branchCollection = branchModel?.collection?.collectionName;
  for (const { name, model } of tenantModels) {
    const collection = model.collection;
    const total = await collection.countDocuments({});
    const missingTenantField = await collection.countDocuments({ tenantId: { $exists: false } });
    const nullTenantField = await collection.countDocuments({ tenantId: null, $and: [{ tenantId: { $exists: true } }] });
    const assignedTenant = await collection.countDocuments({ tenantId: { $exists: true, $nin: [null, ""] } });
    const tenantIds = await collection.distinct("tenantId", { tenantId: { $exists: true, $nin: [null, ""] } });

    const row = {
      model: name,
      collection: collection.collectionName,
      total,
      tenantIdMissing: missingTenantField,
      tenantIdNull: nullTenantField,
      tenantIdAssigned: assignedTenant,
      distinctAssignedTenantCount: tenantIds.length,
    };

    if (model.schema.path("branchId")) {
      row.branchIdMissing = await collection.countDocuments({ branchId: { $exists: false } });
      row.branchIdNull = await collection.countDocuments({ branchId: null, $and: [{ branchId: { $exists: true } }] });
      row.branchIdAssigned = await collection.countDocuments({ branchId: { $exists: true, $ne: null } });

      if (branchCollection) {
        const [result] = await collection.aggregate([
          { $match: { branchId: { $exists: true, $ne: null } } },
          { $lookup: { from: branchCollection, localField: "branchId", foreignField: "_id", as: "__branch" } },
          { $match: { $expr: { $or: [
            { $eq: [{ $size: "$__branch" }, 0] },
            { $ne: ["$tenantId", { $arrayElemAt: ["$__branch.tenantId", 0] }] },
          ] } } },
          { $count: "count" },
        ]).toArray();
        row.missingOrCrossTenantBranchReference = result?.count ?? 0;
      }
    }
    report.collections.push(row);
  }

  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} catch (error) {
  console.error("Tenant ownership report failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  await mongoose.disconnect().catch(() => {});
}

