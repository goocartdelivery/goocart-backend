import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import * as models from "../../dist/models.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const rollback = args.includes("--rollback");
const mappingIndex = args.indexOf("--mapping");
const mappingPath = mappingIndex >= 0 ? path.resolve(args[mappingIndex + 1] ?? "") : "";
const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB;

if (!uri || !mappingPath || (apply && rollback)) {
  console.error("Usage: node scripts/migrations/run-tenant-owner-migration.mjs --mapping <reviewed-json> [--apply|--rollback]");
  process.exit(1);
}
if ((apply || rollback) && process.env.MIGRATION_MODE !== "DISPOSABLE_TEST") {
  throw new Error("Writes are disabled unless MIGRATION_MODE=DISPOSABLE_TEST is explicitly set.");
}

const content = await fs.readFile(mappingPath, "utf8");
const mapping = JSON.parse(content);
if (!/^[a-zA-Z0-9._-]{1,80}$/.test(String(mapping.version ?? "")) || !Array.isArray(mapping.records) || mapping.records.length > 100_000) {
  throw new Error("Mapping must include a short version and at most 100,000 records.");
}
const mappingHash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
const migrationId = `tenant-owner-${mapping.version}-${mappingHash}`;
const seen = new Set();
const resolved = mapping.records.map((entry, index) => {
  const model = models[String(entry.model ?? "")];
  if (!model?.schema?.path("tenantId") || !model?.collection?.collectionName) throw new Error(`Record ${index + 1} names an unsupported tenant-owned model.`);
  const id = String(entry.id ?? "").trim();
  const tenantId = String(entry.tenantId ?? "").trim().toLowerCase();
  if (!id || !/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(tenantId)) throw new Error(`Record ${index + 1} has an invalid ID or tenantId.`);
  if (entry.branchId && !model.schema.path("branchId")) throw new Error(`Record ${index + 1} specifies a branch for a model without branch ownership.`);
  const key = `${model.collection.collectionName}:${id}`;
  if (seen.has(key)) throw new Error(`Duplicate record mapping at row ${index + 1}.`);
  seen.add(key);
  return { model, id, tenantId, branchId: entry.branchId ? String(entry.branchId) : null };
});

const localHost = (hostname) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname);
try {
  await mongoose.connect(uri, { ...(dbName ? { dbName } : {}), serverSelectionTimeoutMS: 10_000 });
  if ((apply || rollback) && (!localHost(mongoose.connection.host) || !mongoose.connection.name.startsWith("goocart_test_"))) {
    throw new Error("Migration writes and rollback are restricted to a loopback goocart_test_* database.");
  }
  const statuses = { ready: 0, missing: 0, alreadyAssigned: 0, conflicting: 0, applied: 0, rolledBack: 0 };
  const checked = [];
  for (const row of resolved) {
    const id = mongoose.isValidObjectId(row.id) ? new mongoose.Types.ObjectId(row.id) : row.id;
    const current = await row.model.collection.findOne({ _id: id }, { projection: { tenantId: 1, branchId: 1 } });
    if (!current) { statuses.missing += 1; checked.push({ ...row, state: "missing" }); continue; }
    if (current.tenantId === row.tenantId && (!row.branchId || String(current.branchId ?? "") === row.branchId)) {
      statuses.alreadyAssigned += 1; checked.push({ ...row, state: "alreadyAssigned", beforeTenantId: current.tenantId ?? null, beforeBranchId: current.branchId ?? null }); continue;
    }
    if ((current.tenantId !== null && current.tenantId !== undefined && current.tenantId !== "") || (row.branchId && current.branchId && String(current.branchId) !== row.branchId)) {
      statuses.conflicting += 1; checked.push({ ...row, state: "conflicting" }); continue;
    }
    if (!await models.Tenant.exists({ tenantId: row.tenantId })) throw new Error(`Mapping references an unknown franchise (${row.tenantId}).`);
    if (row.branchId && !await models.Branch.exists({ _id: row.branchId, tenantId: row.tenantId })) throw new Error(`Mapping references a branch outside its franchise (${row.tenantId}).`);
    statuses.ready += 1; checked.push({ ...row, state: "ready", beforeTenantId: current.tenantId ?? null, beforeBranchId: current.branchId ?? null });
  }

  if (statuses.missing || statuses.conflicting) {
    process.stdout.write(JSON.stringify({ migrationId, database: mongoose.connection.name, mode: "DRY_RUN_OR_BLOCKED", statuses, writes: 0 }, null, 2) + "\n");
    process.exitCode = 2;
  } else if (apply) {
    const ledger = mongoose.connection.collection("migration_runs");
    const journal = mongoose.connection.collection("migration_run_items");
    for (const row of checked) {
      const itemId = `${migrationId}:${row.model.collection.collectionName}:${row.id}`;
      if (row.state === "alreadyAssigned") {
        const pending = await journal.findOne({ _id: itemId, state: "PENDING" });
        if (pending) await journal.updateOne({ _id: itemId, state: "PENDING" }, { $set: { state: "APPLIED", updatedAt: new Date() } });
        continue;
      }
      await journal.updateOne({ _id: itemId }, { $setOnInsert: { migrationId, collection: row.model.collection.collectionName, recordId: row.id, beforeTenantId: row.beforeTenantId, beforeBranchId: row.beforeBranchId, expectedTenantId: row.tenantId, expectedBranchId: row.branchId, state: "PENDING", createdAt: new Date() } }, { upsert: true });
      const id = mongoose.isValidObjectId(row.id) ? new mongoose.Types.ObjectId(row.id) : row.id;
      const update = await row.model.collection.updateOne(
        { _id: id, $or: [{ tenantId: null }, { tenantId: { $exists: false } }, { tenantId: "" }] },
        { $set: { tenantId: row.tenantId, ...(row.branchId ? { branchId: new mongoose.Types.ObjectId(row.branchId) } : {}) } },
      );
      if (update.modifiedCount !== 1) throw new Error(`A mapped record changed after preflight; resume after reviewing ${row.model.collection.collectionName}:${row.id}.`);
      statuses.applied += 1;
      await journal.updateOne({ _id: itemId, state: "PENDING" }, { $set: { state: "APPLIED", updatedAt: new Date() } });
      await ledger.updateOne({ _id: migrationId }, { $set: { migrationId, version: mapping.version, mappingHash, updatedAt: new Date(), completedCount: statuses.applied, lastModel: row.model.modelName, lastId: row.id, mode: "APPLY" } }, { upsert: true });
    }
    process.stdout.write(JSON.stringify({ migrationId, database: mongoose.connection.name, mode: "APPLIED_TO_DISPOSABLE_TEST_DB", statuses }, null, 2) + "\n");
  } else if (rollback) {
    const journal = mongoose.connection.collection("migration_run_items");
    for (const row of checked) {
      const itemId = `${migrationId}:${row.model.collection.collectionName}:${row.id}`;
      const item = await journal.findOne({ _id: itemId, migrationId, state: "APPLIED" });
      if (!item) continue;
      const id = mongoose.isValidObjectId(row.id) ? new mongoose.Types.ObjectId(row.id) : row.id;
      const filter = { _id: id, tenantId: row.tenantId, ...(row.branchId ? { branchId: new mongoose.Types.ObjectId(row.branchId) } : {}) };
      const restore = { tenantId: item.beforeTenantId, ...(row.branchId ? { branchId: item.beforeBranchId ?? null } : {}) };
      const update = await row.model.collection.updateOne(filter, { $set: restore });
      if (update.modifiedCount === 1) {
        statuses.rolledBack += 1;
        await journal.updateOne({ _id: itemId, state: "APPLIED" }, { $set: { state: "ROLLED_BACK", updatedAt: new Date() } });
      }
      else statuses.conflicting += 1;
    }
    process.stdout.write(JSON.stringify({ migrationId, database: mongoose.connection.name, mode: "ROLLED_BACK_IN_DISPOSABLE_TEST_DB", statuses }, null, 2) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ migrationId, database: mongoose.connection.name, mode: "READ_ONLY_DRY_RUN", writes: 0, statuses, note: "Ownership is never inferred. Review every mapping before an isolated test apply." }, null, 2) + "\n");
  }
} finally {
  await mongoose.disconnect().catch(() => {});
}
