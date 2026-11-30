"use strict";

/**
 * Delete approval rules (server/deleteApproval.js) — unit tests, no DB.
 *   node tests/test-delete-approval.js
 */

const assert = require("assert");
const da = require("../server/deleteApproval");
const { describe, moduleOf } = require("../server/audit");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`); }
}

console.log("Delete approval rules");
test("nearest explicit value wins (own → parent → … → top level); none → not required", () => {
  assert.strictEqual(da.resolveApproval([null, null, 1]), true, "inherited from the top level");
  assert.strictEqual(da.resolveApproval([0, null, 1]), false, "own 'not required' overrides the parent");
  assert.strictEqual(da.resolveApproval([1, 0]), true);
  assert.strictEqual(da.resolveApproval([null, undefined]), false);
  assert.strictEqual(da.resolveApproval([]), false);
  assert.strictEqual(da.resolveApproval(["1"]), true, "DB strings");
});

test("folder tree: required on a parent reaches every sub-folder until one overrides it", () => {
  //  1 (required) ─ 2 (inherit) ─ 3 (inherit)
  //               └ 4 (not required) ─ 5 (inherit)
  //  6 (inherit, top level)
  const eff = da.effectiveFolderMap([
    { id: 1, parent_id: null, delete_approval: 1 },
    { id: 2, parent_id: 1, delete_approval: null },
    { id: 3, parent_id: 2, delete_approval: null },
    { id: 4, parent_id: 1, delete_approval: 0 },
    { id: 5, parent_id: 4, delete_approval: null },
    { id: 6, parent_id: null, delete_approval: null },
  ]);
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6].map((id) => eff.get(id)), [true, true, true, false, false, false]);
});

test("file: own rule first, otherwise its folder's effective rule", () => {
  assert.strictEqual(da.effectiveFileRule(null, true), true, "inherits the folder");
  assert.strictEqual(da.effectiveFileRule(null, false), false);
  assert.strictEqual(da.effectiveFileRule(1, false), true, "own required");
  assert.strictEqual(da.effectiveFileRule(0, true), false, "own not required");
});

test("Super Admin is recognised; rule labels for the audit", () => {
  assert.strictEqual(da.isSuperAdmin({ roles: ["super_admin"] }), true);
  assert.strictEqual(da.isSuperAdmin({ roles: ["finance"] }), false);
  assert.strictEqual(da.isSuperAdmin(null), false);
  assert.deepStrictEqual([null, 1, 0].map(da.ruleLabel), ["inherit", "required", "not_required"]);
});

test("audit: delete_request.* and *.delete_approval belong to Data Warrior with readable descriptions", () => {
  for (const a of ["delete_request.created", "delete_request.approved", "delete_request.rejected", "folder.delete_approval", "file.delete_approval"]) {
    assert.strictEqual(moduleOf(a), "data_warrior", a);
  }
  assert.ok(describe("delete_request.created", { kind: "folder", name: "Invoices", folders: 3, files: 9 }, 1).includes("waiting for Super Admin approval"));
  assert.ok(describe("delete_request.approved", { name: "Invoices", requested_by: "Budi", folders_deleted: 3, files_deleted: 9 }, 1).includes("Approved (ACC)"));
  assert.ok(describe("delete_request.rejected", { name: "Invoices", note: "masih dipakai" }, 1).includes("masih dipakai"));
  assert.ok(describe("folder.delete_approval", { name: "Invoices", from: "inherit", to: "required" }, 1).includes("to required"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
