import assert from "node:assert/strict";
import test from "node:test";
import { homepageBuildIsSupported, homepageSectionIsVisible } from "../dist/lib/homepageConfig.js";

const now = new Date("2026-12-18T12:00:00.000Z");

test("homepage section gates honor visibility, service, and publishing window", () => {
  assert.equal(homepageSectionIsVisible({ visible: true, service: "FOOD" }, "FOOD", now), true);
  assert.equal(homepageSectionIsVisible({ service: "FOOD" }, "GROCERY", now), false);
  assert.equal(homepageSectionIsVisible({ visible: false }, "FOOD", now), false);
  assert.equal(homepageSectionIsVisible({ startsAt: "2026-12-18T12:00:01Z" }, "FOOD", now), false);
  assert.equal(homepageSectionIsVisible({ endsAt: "2026-12-18T12:00:00Z" }, "FOOD", now), false);
  assert.equal(homepageSectionIsVisible({ startsAt: "not-a-date" }, "FOOD", now), false);
  assert.equal(homepageSectionIsVisible({ startsAt: "2026-12-18T11:00:00Z", endsAt: "2026-12-18T13:00:00Z" }, "FOOD", now), true);
});

test("published homepage build gates are inclusive and reject unsupported builds", () => {
  assert.equal(homepageBuildIsSupported(10, 10, 20), true);
  assert.equal(homepageBuildIsSupported(20, 10, 20), true);
  assert.equal(homepageBuildIsSupported(9, 10, 20), false);
  assert.equal(homepageBuildIsSupported(21, 10, 20), false);
  assert.equal(homepageBuildIsSupported(10.5, 10, 20), false);
  assert.equal(homepageBuildIsSupported(10, 10, null), true);
});
