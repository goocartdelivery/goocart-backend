import mongoose from "mongoose";

const applyChanges = process.argv.includes("--apply");
const mongoUri = process.env.MONGODB_URI;
if (!mongoUri) throw new Error("MONGODB_URI is required");

function scopeForRole(role) {
  const value = String(role ?? "").toUpperCase();
  if (value === "CUSTOMER") return "CUSTOMER";
  if (["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(value)) return "VENDOR";
  if (value === "DELIVERY_PARTNER") return "PARTNER";
  return "PLATFORM";
}

await mongoose.connect(mongoUri, process.env.MONGODB_DB ? { dbName: process.env.MONGODB_DB } : {});
try {
  const db = mongoose.connection.db;
  if (!db) throw new Error("MongoDB connection has no selected database");
  const users = db.collection("users");
  const rows = await users.find({}, { projection: { role: 1, phone: 1 } }).toArray();
  const counts = new Map();
  const phoneCounts = new Map();
  let usersWithPhone = 0;

  for (const row of rows) {
    const scope = scopeForRole(row.role);
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
    if (typeof row.phone === "string" && row.phone.length > 0) {
      usersWithPhone += 1;
      const key = `${scope}\0${row.phone}`;
      phoneCounts.set(key, (phoneCounts.get(key) ?? 0) + 1);
    }
  }

  const duplicateScopeGroups = [...phoneCounts.values()].filter((count) => count > 1).length;
  if (duplicateScopeGroups) {
    throw new Error(`Found ${duplicateScopeGroups} duplicate phone value(s) inside the same app scope. Resolve them before migration; no changes were made.`);
  }

  console.log(JSON.stringify({
    database: db.databaseName,
    users: rows.length,
    usersWithPhone,
    accountsByScope: Object.fromEntries(counts),
    action: applyChanges ? "apply" : "dry-run",
  }, null, 2));

  if (!applyChanges) {
    console.log("Dry run only. Review this output, then run with --apply to backfill phone scopes and replace the global unique phone index.");
  } else {
    if (rows.length) {
      await users.bulkWrite(rows.map((row) => ({
        updateOne: { filter: { _id: row._id }, update: { $set: { phoneScope: scopeForRole(row.role) } } },
      })), { ordered: false });
    }

    await users.createIndex(
      { phoneScope: 1, phone: 1 },
      { unique: true, partialFilterExpression: { phone: { $type: "string" } }, name: "phone_scope_phone_unique" },
    );

    const indexes = await users.indexes();
    for (const index of indexes) {
      const keys = Object.keys(index.key ?? {});
      if (index.unique && keys.length === 1 && keys[0] === "phone") {
        await users.dropIndex(index.name);
        console.log(`Removed old global phone index: ${index.name}`);
      }
    }
    console.log("Phone scopes migrated. The same phone can now be used once in Customer, Vendor, Partner, and internal staff accounts.");
  }
} finally {
  await mongoose.disconnect();
}
