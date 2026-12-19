import test from "node:test";
import assert from "node:assert/strict";
import { requestId, requestLog } from "../dist/lib/requestLog.js";

function response() {
  const handlers = {};
  return {
    statusCode: 200,
    headers: {},
    on(event, callback) { handlers[event] = callback; return this; },
    setHeader(name, value) { this.headers[name] = value; },
    finish() { handlers.finish?.(); },
  };
}

test("request IDs accept safe caller IDs and replace malformed ones", () => {
  const req = { get: () => "trace:abc-123" };
  const res = response();
  requestId(req, res, () => {});
  assert.equal(req.requestId, "trace:abc-123");
  assert.equal(res.headers["x-request-id"], "trace:abc-123");

  const malformed = { get: () => "unsafe\nvalue" };
  requestId(malformed, response(), () => {});
  assert.match(malformed.requestId, /^[0-9a-f-]{36}$/i);
});

test("request logs omit query values and include the request ID", () => {
  const req = { path: "/api/v1/orders", url: "/api/v1/orders?phone=private", method: "GET", originalUrl: "/api/v1/orders?phone=private", requestId: "test-trace" };
  const res = response();
  let line;
  const originalLog = console.log;
  console.log = (value) => { line = value; };
  try {
    requestLog(req, res, () => {});
    res.finish();
  } finally {
    console.log = originalLog;
  }
  const record = JSON.parse(line);
  assert.equal(record.requestId, "test-trace");
  assert.equal(record.path, "/api/v1/orders");
  assert.equal(line.includes("private"), false);
});
