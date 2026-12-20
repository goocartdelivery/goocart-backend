import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const host = "127.0.0.1";
const port = Number(process.env.QA_API_PORT || 3001);
const database = "goocart_admin_qa";
let replSet;
let backend;
let shuttingDown = false;

function ensurePortFree() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once("error", (error) => reject(new Error(`QA API port ${port} is already in use. Stop only the known GooCart QA process or set QA_API_PORT to a free port.`, { cause: error })));
    probe.listen(port, host, () => probe.close((error) => error ? reject(error) : resolve()));
  });
}

function childEnvironment(uri) {
  const allowlistedKeys = ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ComSpec"];
  const env = Object.fromEntries(allowlistedKeys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  Object.assign(env, {
    NODE_ENV: "test",
    GOOCART_QA: "1",
    PORT: String(port),
    MONGODB_URI: uri,
    MONGODB_DB: database,
    // Fail closed for all outbound provider integrations in the QA backend.
    GMAIL_USER: "", GMAIL_CLIENT_ID: "", GMAIL_CLIENT_SECRET: "", GMAIL_REFRESH_TOKEN: "",
    MSG91_AUTH_KEY: "", MSG91_TEMPLATE_ID: "", JWT_SECRET: randomBytes(32).toString("hex"),
    RAZORPAY_KEY_ID: "", RAZORPAY_KEY_SECRET: "", RAZORPAY_WEBHOOK_SECRET: "",
    AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "", AWS_REGION: "", AWS_BUCKET: "",
    FIREBASE_SERVICE_ACCOUNT_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "", GOOGLE_PLACES_API_KEY: "",
    TWILIO_ACCOUNT_SID: "", TWILIO_API_KEY_SID: "", TWILIO_API_KEY_SECRET: "", TWILIO_AUTH_TOKEN: "",
    TWILIO_CONTENT_SID: "", TWILIO_MESSAGING_SERVICE_SID: "", TWILIO_PHONE_NUMBER: "",
  });
  return env;
}

async function seedSyntheticAccounts(uri) {
  const mongooseModule = await import("mongoose");
  const mongoose = mongooseModule.default;
  await mongoose.connect(uri, { dbName: database });
  try {
    const [{ User, Tenant, Branch, SubscriptionPlan }, { hashPassword }] = await Promise.all([
      import("../dist/models.js"), import("../dist/lib/auth.js"),
    ]);
    const services = ["FOOD", "GROCERY", "VEGETABLES", "MEAT", "BIKE_TAXI", "PARCEL"];
    const plan = await SubscriptionPlan.create({ code: "QA_ALL_SERVICES", name: "QA All Services", active: true, services, maxBranches: 10, maxVendors: 50, price: 0 });
    const tenants = await Promise.all([
      Tenant.create({ tenantId: "jangareddigudem-test", name: "Jangareddigudem Test Franchise", status: "ACTIVE", plan: plan.code, planId: plan._id, subscriptionStatus: "ACTIVE", services, location: { city: "Jangareddigudem", state: "Andhra Pradesh", country: "India", timezone: "Asia/Kolkata" } }),
      Tenant.create({ tenantId: "eluru-test", name: "Eluru Test Franchise", status: "ACTIVE", plan: plan.code, planId: plan._id, subscriptionStatus: "ACTIVE", services, location: { city: "Eluru", state: "Andhra Pradesh", country: "India", timezone: "Asia/Kolkata" } }),
    ]);
    const branches = await Promise.all([
      Branch.create({ tenantId: tenants[0].tenantId, name: "Jangareddigudem Central Test", city: "Jangareddigudem", status: "ACTIVE", location: { latitude: 17.116, longitude: 81.289 }, config: {} }),
      Branch.create({ tenantId: tenants[0].tenantId, name: "Jangareddigudem East Test", city: "Jangareddigudem", status: "ACTIVE", location: { latitude: 17.121, longitude: 81.303 }, config: {} }),
      Branch.create({ tenantId: tenants[1].tenantId, name: "Eluru Central Test", city: "Eluru", status: "ACTIVE", location: { latitude: 16.711, longitude: 81.103 }, config: {} }),
      Branch.create({ tenantId: tenants[1].tenantId, name: "Eluru West Test", city: "Eluru", status: "ACTIVE", location: { latitude: 16.704, longitude: 81.088 }, config: {} }),
    ]);

    const accountSpecs = [
      { key: "superAdmin", name: "QA Super Admin", role: "SUPER_ADMIN" },
      { key: "franchiseAAdmin", name: "QA Franchise A Admin", role: "FRANCHISE_ADMIN", tenantId: tenants[0].tenantId },
      { key: "franchiseBAdmin", name: "QA Franchise B Admin", role: "FRANCHISE_ADMIN", tenantId: tenants[1].tenantId },
      { key: "branchA1Admin", name: "QA Branch A1 Admin", role: "BRANCH_ADMIN", tenantId: tenants[0].tenantId, branchId: branches[0]._id, assignedBranchIds: [branches[0]._id] },
      { key: "branchA2Admin", name: "QA Branch A2 Admin", role: "BRANCH_ADMIN", tenantId: tenants[0].tenantId, branchId: branches[1]._id, assignedBranchIds: [branches[1]._id] },
      { key: "financeExecutive", name: "QA Finance Executive", role: "FINANCE_ADMIN" },
      { key: "supportExecutive", name: "QA Support Executive", role: "SUPPORT_ADMIN" },
    ];
    const credentials = [];
    for (const spec of accountSpecs) {
      const email = `${spec.key}@qa.goocart.local`;
      const password = `Qa-${randomBytes(18).toString("hex")}`;
      await User.create({ email, name: spec.name, role: spec.role, status: "ACTIVE", passwordHash: await hashPassword(password), ...(spec.tenantId ? { tenantId: spec.tenantId } : {}), ...(spec.branchId ? { branchId: spec.branchId } : {}), ...(spec.assignedBranchIds ? { assignedBranchIds: spec.assignedBranchIds } : {}) });
      credentials.push({ role: spec.name, email, password });
    }
    return credentials;
  } finally {
    await mongoose.disconnect();
  }
}

async function waitForReady(url) {
  const deadline = Date.now() + 45_000;
  let lastError;
  while (Date.now() < deadline) {
    if (backend?.exitCode !== null) throw new Error(`Backend exited early with code ${backend.exitCode}`);
    try {
      const response = await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return await response.json();
      lastError = new Error(`Readiness returned HTTP ${response.status}`);
    } catch (error) { lastError = error; }
    await delay(500);
  }
  throw new Error(`Backend did not become ready at ${url}: ${lastError instanceof Error ? lastError.message : "unknown error"}`);
}

async function cleanup() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (backend && backend.exitCode === null) {
    backend.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => backend.once("exit", resolve)), delay(7000)]);
    if (backend.exitCode === null) backend.kill("SIGKILL");
  }
  await replSet?.stop();
  console.log("Local QA Backend and disposable MongoDB replica set stopped.");
}

await ensurePortFree();
console.log("Starting disposable, local-only MongoDB replica set…");
replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" }, instanceOpts: [{ ip: host }] });
const uri = replSet.getUri(database, host);
const credentials = await seedSyntheticAccounts(uri);
console.log(`Seeded synthetic QA database '${database}' with two franchises, four branches and seven supported administrator roles.`);

backend = spawn(process.execPath, ["dist/index.js"], { cwd: process.cwd(), env: childEnvironment(uri), stdio: "inherit", windowsHide: true });
backend.once("exit", (code) => { if (!shuttingDown) { console.error(`QA Backend exited (${code}).`); void cleanup(); } });
process.once("SIGINT", () => { void cleanup().then(() => process.exit(0)); });
process.once("SIGTERM", () => { void cleanup().then(() => process.exit(0)); });

try {
  const readiness = await waitForReady(`http://${host}:${port}`);
  const routeCheck = await fetch(`http://${host}:${port}/api/v1/tenants`);
  if (routeCheck.status !== 401) throw new Error(`Expected the protected tenant API to return 401 without a session; got ${routeCheck.status}.`);
  console.log(`Backend ready: http://${host}:${port}/health/live, /health/ready; MongoDB: ${readiness.data?.mongo ?? "connected"}; protected tenant route responds 401 without authentication.`);
  console.log("Synthetic local QA login credentials (generated for this run only; not saved to files):");
  for (const account of credentials) console.log(`${account.role}: ${account.email} / ${account.password}`);
  console.log("Press Ctrl+C to stop the backend and disposable database.");
  await new Promise((resolve) => backend.once("exit", resolve));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Local QA stack failed to start.");
  process.exitCode = 1;
} finally {
  await cleanup();
}
