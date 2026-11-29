import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PRODUCT_TEST_STATUSES,
  canAcceptStoreOrder,
  canChangeProductTestStatus,
  isLandingVisible,
  isProductTestStatus,
  nextProductTestStatuses,
  parseProductTestStatus,
} from "../src/lib/product-test-status.ts";
import { PIPELINE_TABS, filterProductsByTab } from "../src/lib/product-pipeline.ts";
import type { ProductTestingStatus } from "../src/types/index.ts";

test("exactly three statuses", () => {
  assert.deepEqual([...PRODUCT_TEST_STATUSES], ["research", "winner", "failed"]);
  for (const old of ["under_research", "ready_for_test", "testing"]) {
    assert.equal(isProductTestStatus(old), false, old);
  }
});

test("allowed transitions are exactly the four the owner listed", () => {
  const allowed: string[] = [];
  for (const from of PRODUCT_TEST_STATUSES) {
    for (const to of PRODUCT_TEST_STATUSES) {
      if (from !== to && canChangeProductTestStatus(from, to)) allowed.push(`${from}->${to}`);
    }
  }
  assert.deepEqual(allowed.sort(), ["failed->research", "research->failed", "research->winner", "winner->failed"]);
});

test("forbidden transitions", () => {
  assert.equal(canChangeProductTestStatus("winner", "research"), false);
  assert.equal(canChangeProductTestStatus("failed", "winner"), false);
});

test("keeping the same status is not a change and is allowed", () => {
  for (const s of PRODUCT_TEST_STATUSES) assert.equal(canChangeProductTestStatus(s, s), true);
});

test("next statuses never include the current one", () => {
  for (const s of PRODUCT_TEST_STATUSES) assert.equal(nextProductTestStatuses(s).includes(s), false);
});

test("storefront eligibility: research and winner accept orders, failed refuses", () => {
  assert.equal(canAcceptStoreOrder("research", "landing_page"), true);
  assert.equal(canAcceptStoreOrder("winner", "landing_page"), true);
  assert.equal(canAcceptStoreOrder("failed", "landing_page"), false);
});

test("storefront eligibility: a WhatsApp-only product never takes storefront orders", () => {
  for (const s of PRODUCT_TEST_STATUSES) assert.equal(canAcceptStoreOrder(s, "whatsapp"), false, s);
});

test("landing page hidden only for failed", () => {
  assert.equal(isLandingVisible("research"), true);
  assert.equal(isLandingVisible("winner"), true);
  assert.equal(isLandingVisible("failed"), false);
});

test("unexpected or legacy values read as research", () => {
  assert.equal(parseProductTestStatus("testing"), "research");
  assert.equal(parseProductTestStatus(null), "research");
  assert.equal(parseProductTestStatus("winner"), "winner");
});

test("one tab per status, each product in exactly one tab", () => {
  assert.deepEqual(PIPELINE_TABS.map((t) => t.id), ["research", "winner", "failed"]);
  const rows: { id: number; test_status: ProductTestingStatus }[] = [
    { id: 1, test_status: "research" },
    { id: 2, test_status: "winner" },
    { id: 3, test_status: "failed" },
    { id: 4, test_status: "research" },
  ];
  const seen = PIPELINE_TABS.flatMap((t) => filterProductsByTab(rows, t.id).map((r) => r.id)).sort();
  assert.deepEqual(seen, [1, 2, 3, 4]);
});
