import assert from "node:assert/strict";
import test from "node:test";
import { startTestServer, stopTestServer } from "./harness.mjs";

test("customer services fail closed when fare pricing is missing", async (t) => {
  const { baseUrl } = await startTestServer();
  t.after(stopTestServer);
  const response = await fetch(`${baseUrl}/api/v1/customer/services`);
  assert.equal(response.status, 200);
  const body = await response.json();
  const services = new Map(body.data.services.map((service) => [service.name, service]));
  for (const name of ["Bike Taxi", "Parcel"]) {
    assert.equal(services.get(name)?.enabled, false);
    assert.equal(services.get(name)?.pricingConfigured, false);
  }
});
