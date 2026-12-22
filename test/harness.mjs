// Shared setup for integration tests: a real in-memory MongoDB replica set
// (so multi-document transactions work exactly like they do against Atlas),
// the real compiled Express app on an ephemeral port, and a couple of thin
// helpers so each test file stays focused on the behaviour it's proving
// rather than plumbing. No mocks — every request in these tests goes through
// the actual HTTP layer and the actual database driver.

import http from "node:http";
import crypto from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";

let replSet;
let server;
let baseUrl;
let externalTestDatabaseName;

export async function startTestServer() {
  process.env.JWT_SECRET ||= "local-test-only-serviceability-signing-key";
  const configuredTestUri = process.env.TEST_MONGODB_URI?.trim();
  if (configuredTestUri) {
    // Integration tests require a local replica set because order and stock
    // paths use Mongo transactions. Restrict this override to loopback so a
    // typo cannot point the suite at staging or production data.
    let hostname;
    try { hostname = new URL(configuredTestUri).hostname; }
    catch { throw new Error("TEST_MONGODB_URI must be a valid MongoDB URL"); }
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname)) {
      throw new Error("TEST_MONGODB_URI must point to a local MongoDB replica set");
    }
    process.env.MONGODB_URI = configuredTestUri;
    externalTestDatabaseName = `goocart_test_${process.pid}_${Date.now()}`;
    process.env.MONGODB_DB = externalTestDatabaseName;
  } else {
    // Each test file owns one replica set. The package test script runs files
    // serially, and a longer launch timeout avoids false failures on Windows
    // when mongod startup is slower under local development-server load.
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: "wiredTiger" },
      instanceOpts: [{ launchTimeout: 60_000 }],
    });
    await replSet.waitUntilRunning();
    process.env.MONGODB_URI = replSet.getUri();
    process.env.MONGODB_DB = "goocart_test";
  }
  // Prevents server/src/index.ts from also calling httpServer.listen() on the
  // configured PORT — we bind our own ephemeral port below instead.
  process.env.VERCEL = "1";
  // Gmail credentials are deliberately never set in the test environment, so
  // email.ts's configured() check fails closed and every test run hits the
  // safe console-fallback path — no test ever sends a real email.
  delete process.env.GMAIL_USER;
  delete process.env.GMAIL_CLIENT_ID;
  delete process.env.GMAIL_CLIENT_SECRET;
  delete process.env.GMAIL_REFRESH_TOKEN;

  const [{ default: app }, { connectDb }] = await Promise.all([import("../dist/index.js"), import("../dist/lib/db.js")]);
  // VERCEL=1 makes index.ts treat this as serverless, which skips its own
  // eager connectDb() call (and its httpServer.listen()) — the Express
  // middleware would still connect lazily on the first request, but that
  // would race the first test request rather than guaranteeing readiness.
  await connectDb();

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  const mongoose = (await import("mongoose")).default;
  return { baseUrl, mongoose };
}

export async function stopTestServer() {
  await new Promise((resolve) => server?.close(resolve));
  const mongoose = (await import("mongoose")).default;
  // TEST_MONGODB_URI is restricted to loopback above. Drop only the exact
  // generated database name, never a caller-selected database or URI value.
  const expectedName = `goocart_test_${process.pid}_`;
  if (externalTestDatabaseName?.startsWith(expectedName) && mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
  await replSet?.stop();
  externalTestDatabaseName = undefined;
}

export function getBaseUrl() {
  return baseUrl;
}

async function json(res) {
  const body = await res.json();
  return { status: res.status, body };
}

export async function apiPost(path, body, token) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return json(res);
}

export async function apiGet(path, token, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  return json(res);
}

/**
 * Requests a real OTP through the real route, then overrides its hash to a
 * known value — the plaintext code is never available to a caller (only its
 * hash is stored, matching production), so this drives verification through
 * the exact same document/hash comparison the server itself performs.
 */
export async function knownOtpCode(identifier, purpose, token) {
  const req = await apiPost("/api/v1/auth/otp/request", { identifier, purpose }, token);
  if (req.status !== 200) throw new Error(`otp/request failed: ${JSON.stringify(req.body)}`);

  const { Otp } = await import("../dist/models.js");
  const code = "123456";
  const codeHash = crypto.createHash("sha256").update(code).digest("hex");
  await Otp.updateOne({ identifier, purpose, consumedAt: null }, { $set: { codeHash } }, { sort: { createdAt: -1 } });
  return code;
}

let signupCounter = 0;

/** Real signup through the real auth route — returns { user, token }. */
export async function signupUser(namePrefix = "Test User") {
  signupCounter += 1;
  const email = `${namePrefix.toLowerCase().replace(/\s+/g, ".")}.${Date.now()}.${signupCounter}@test.goocart.local`;
  const { status, body } = await apiPost("/api/v1/auth/signup", { email, password: "TestPass123!", name: namePrefix });
  if (status !== 200) throw new Error(`signup failed: ${JSON.stringify(body)}`);
  return { user: body.data.user, token: body.data.token, email };
}
