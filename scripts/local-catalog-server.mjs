import crypto from "node:crypto";
import http from "node:http";
import { MongoMemoryReplSet } from "mongodb-memory-server";

// This launcher is deliberately isolated from Atlas: the backend points only
// at a fresh, temporary in-memory replica set for this process.
process.env.VERCEL = "1"; // export the Express app without binding another port
process.env.MONGODB_DB = "goocart_local_catalog";
process.env.ADMIN_USER_EMAILS = "catalog-admin@local.test";
process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.ALLOWED_ORIGINS = "http://localhost:3000,http://127.0.0.1:3000,http://localhost:8081";

const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
process.env.MONGODB_URI = mongo.getUri();

const [{ default: app }, { connectDb, disconnectDb }] = await Promise.all([
  import("../dist/index.js"),
  import("../dist/lib/db.js"),
]);
await connectDb();

const server = http.createServer(app);
server.listen(3001, async () => {
  const password = `${crypto.randomBytes(18).toString("base64url")}aA1!`;
  const response = await fetch("http://127.0.0.1:3001/api/v1/auth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "signup", email: "catalog-admin@local.test", name: "Local Catalog Admin", password }),
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    console.error("Could not create the local admin login:", result.error?.message ?? response.status);
    process.exitCode = 1;
    server.close();
    await disconnectDb();
    await mongo.stop();
    return;
  }
  console.log("Local catalog API: http://localhost:3001");
  console.log("Database: temporary in-memory replica set (no production connection)");
  console.log("Local admin email: catalog-admin@local.test");
  console.log(`Local admin password: ${password}`);
  console.log("Press Ctrl+C to stop; all local data will be discarded.");
});

async function shutdown() {
  server.close();
  await disconnectDb();
  await mongo.stop();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
