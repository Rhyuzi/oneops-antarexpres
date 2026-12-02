"use strict";

/**
 * Asset Management + lease reminders — unit tests (no DB):
 *   - asset validation (Mobil / Gudang, Sewa / Milik, dates, No Pol)
 *   - H-10 … H-7 window from the lease end date (WIB calendar days)
 *   - slots 10:00 / 12:00 / 15:00 WIB: passed slots, next slot delay
 *   - recipients "like permissions" (roles / users, Super Admin always)
 *   - scheduler: fires the right slot, reschedules, unref'd, stop() leaves no handle
 *   - permission registry, migration 018, audit module + descriptions
 *
 *   node tests/test-lease-reminder.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const lr = require("../server/assets/leaseReminder");
const svc = require("../server/assets/service");
const { PERMISSION_KEYS, MODULE_LABELS } = require("../server/permissionRegistry");
const { describe, moduleOf } = require("../server/audit");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FAIL ${name}\n       ${String(err.message).split("\n").join("\n       ")}`); }
}
const throwsCode = (fn, code) => assert.throws(fn, (e) => e.code === code, `expected ${code}`);
/** UTC epoch for a WIB wall-clock time. */
const wib = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+07:00`);

// An await that never settles would let Node exit with code 0 — make that a failure.
process.on("exit", (code) => {
  if (code === 0 && passed + failed < TOTAL) {
    console.log(`  FAIL stopped after ${passed + failed}/${TOTAL} tests (pending promise)`);
    process.exitCode = 1;
  }
});
const TOTAL = 12;

(async () => {
  console.log("Asset validation");
  await test("Mobil needs a No Pol (normalised upper-case); Gudang never stores one", () => {
    const car = svc.validateAsset({ vendor_name: " PT  Maju ", asset_type: "Mobil", plate_no: " b 1234  xy ", location: "Jakarta", ownership: "sewa", start_date: "2026-01-01", end_date: "2026-12-31" });
    assert.strictEqual(car.vendor_name, "PT Maju");
    assert.strictEqual(car.asset_type, "mobil");
    assert.strictEqual(car.plate_no, "B 1234 XY");
    throwsCode(() => svc.validateAsset({ vendor_name: "PT Maju", asset_type: "mobil", plate_no: "", location: "Jakarta", ownership: "milik" }), "PLATE_INVALID");
    const wh = svc.validateAsset({ vendor_name: "CV Gudang", asset_type: "gudang", plate_no: "B 1 X", location: "Bekasi", ownership: "milik" });
    assert.strictEqual(wh.plate_no, null, "Gudang plate ignored");
    assert.strictEqual(svc.assetLabel({ vendor_name: "CV Gudang", asset_type: "gudang" }), "CV Gudang - Gudang");
    assert.strictEqual(svc.assetLabel({ vendor_name: "PT Maju", asset_type: "mobil" }), "PT Maju - Mobil");
  });
  await test("Sewa requires start + end dates (end ≥ start); Milik dates optional; invalid values refused", () => {
    const base = { vendor_name: "PT Maju", asset_type: "gudang", location: "Bekasi" };
    throwsCode(() => svc.validateAsset({ ...base, ownership: "sewa", start_date: "2026-01-01" }), "DATES_REQUIRED");
    throwsCode(() => svc.validateAsset({ ...base, ownership: "sewa", start_date: "2026-05-01", end_date: "2026-04-30" }), "DATE_ORDER");
    throwsCode(() => svc.validateAsset({ ...base, ownership: "sewa", start_date: "2026-02-30", end_date: "2026-04-30" }), "DATE_INVALID");
    throwsCode(() => svc.validateAsset({ ...base, ownership: "rent" }), "OWNERSHIP_INVALID");
    throwsCode(() => svc.validateAsset({ ...base, asset_type: "truck", ownership: "milik" }), "TYPE_INVALID");
    throwsCode(() => svc.validateAsset({ ...base, vendor_name: "X", ownership: "milik" }), "VENDOR_INVALID");
    throwsCode(() => svc.validateAsset({ ...base, location: "", ownership: "milik" }), "LOCATION_INVALID");
    const owned = svc.validateAsset({ ...base, ownership: "milik" });
    assert.strictEqual(owned.start_date, null);
    assert.strictEqual(owned.end_date, null);
    const same = svc.validateAsset({ ...base, ownership: "sewa", start_date: "2026-05-01", end_date: "2026-05-01" });
    assert.strictEqual(same.end_date, "2026-05-01", "one-day lease allowed");
  });

  console.log("H-10 … H-7 window");
  await test("reminderDay: only Sewa with an end date, inclusive 10 and 7 days before", () => {
    const today = "2026-11-30";
    const sewa = (end) => ({ ownership: "sewa", end_date: end });
    assert.strictEqual(lr.reminderDay(sewa("2026-12-10"), today), 10, "H-10 included");
    assert.strictEqual(lr.reminderDay(sewa("2026-12-09"), today), 9);
    assert.strictEqual(lr.reminderDay(sewa("2026-12-08"), today), 8);
    assert.strictEqual(lr.reminderDay(sewa("2026-12-07"), today), 7, "H-7 included");
    assert.strictEqual(lr.reminderDay(sewa("2026-12-11"), today), null, "H-11 too early");
    assert.strictEqual(lr.reminderDay(sewa("2026-12-06"), today), null, "H-6 after the window");
    assert.strictEqual(lr.reminderDay({ ownership: "milik", end_date: "2026-12-08" }, today), null, "Milik never");
    assert.strictEqual(lr.reminderDay({ ownership: "sewa", end_date: null }, today), null);
    // Month / year boundaries are plain calendar days.
    assert.strictEqual(lr.reminderDay(sewa("2027-01-05"), "2026-12-26"), 10);
    assert.strictEqual(lr.reminderDay(sewa("2028-03-01"), "2028-02-22"), 8, "leap year");
  });
  await test("dueStatus buckets used by the list filter", () => {
    const t = "2026-11-30";
    const s = (end) => lr.dueStatus({ ownership: "sewa", end_date: end }, t);
    assert.deepStrictEqual(
      ["2026-11-29", "2026-11-30", "2026-12-06", "2026-12-07", "2026-12-10", "2026-12-11", null].map(s),
      ["expired", "critical", "critical", "reminder", "reminder", "active", "no_date"]
    );
    assert.strictEqual(lr.dueStatus({ ownership: "milik", end_date: "2026-12-08" }, t), "owned");
  });
  await test("WIB calendar date: 23:30 UTC is already the next day in Jakarta", () => {
    assert.strictEqual(lr.wibNow(Date.parse("2026-11-30T16:59:00Z")).date, "2026-11-30");
    assert.strictEqual(lr.wibNow(Date.parse("2026-11-30T17:00:00Z")).date, "2026-12-01");
    assert.strictEqual(lr.wibNow(wib("2026-12-01", "10:00")).minutes, 600);
  });

  console.log("Slots 10:00 / 12:00 / 15:00 WIB");
  await test("passedSlots + nextSlot follow WIB wall-clock time", () => {
    const d = "2026-11-30";
    assert.deepStrictEqual(lr.passedSlots(wib(d, "09:59")), []);
    assert.deepStrictEqual(lr.passedSlots(wib(d, "10:00")), ["10:00"]);
    assert.deepStrictEqual(lr.passedSlots(wib(d, "14:59")), ["10:00", "12:00"]);
    assert.deepStrictEqual(lr.passedSlots(wib(d, "23:00")), ["10:00", "12:00", "15:00"]);
    let n = lr.nextSlot(wib(d, "09:00"));
    assert.deepStrictEqual([n.slot, n.date, n.delayMs], ["10:00", d, 3600 * 1000]);
    n = lr.nextSlot(wib(d, "10:00"));
    assert.deepStrictEqual([n.slot, n.delayMs], ["12:00", 2 * 3600 * 1000], "exactly at 10:00 → next is 12:00");
    n = lr.nextSlot(wib(d, "13:30"));
    assert.deepStrictEqual([n.slot, n.delayMs], ["15:00", 90 * 60 * 1000]);
    n = lr.nextSlot(wib(d, "16:00"));
    assert.deepStrictEqual([n.slot, n.date, n.delayMs], ["10:00", "2026-12-01", 18 * 3600 * 1000], "after 15:00 → tomorrow 10:00");
  });

  await test("scheduler: fires 10:00 then 12:00 then 15:00, unref'd timers, stop() clears the handle", async () => {
    let clock = wib("2026-11-30", "09:30");
    const timers = [];
    const runs = [];
    const fakeTimer = (fn, ms) => {
      const h = { fn, ms, unrefd: false, unref() { this.unrefd = true; } };
      timers.push(h);
      return h;
    };
    const fired = (slot) => new Promise((resolve) => { runs.waiters = runs.waiters || []; runs.waiters.push([slot, resolve]); });
    assert.strictEqual(lr.startScheduler({
      now: () => clock,
      setTimer: fakeTimer,
      catchUp: false,
      log: () => {},
      generate: async ({ slot, now }) => { runs.push([slot, lr.wibNow(now).date]); return { created: 1 }; },
      onRun: (slot) => (runs.waiters || []).filter(([s]) => s === slot).forEach(([, r]) => r()),
    }), true);
    assert.strictEqual(lr.startScheduler({}), false, "second start is a no-op");
    assert.strictEqual(timers.length, 1);
    assert.strictEqual(timers[0].ms, 30 * 60 * 1000, "first timer → 10:00 WIB");
    assert.ok(timers[0].unrefd, "timer never keeps the process alive");

    for (const [slot, at] of [["10:00", "10:00"], ["12:00", "12:00"], ["15:00", "15:00"]]) {
      clock = wib("2026-11-30", at);
      const done = fired(slot);
      const before = timers.length;
      timers[timers.length - 1].fn();
      await done;
      await new Promise((r) => setImmediate(r)); // the next timer is set after onRun
      assert.strictEqual(timers.length, before + 1, `rescheduled after ${slot}`);
    }
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(runs.map((r) => r[0]), ["10:00", "12:00", "15:00"]);
    assert.strictEqual(timers.length, 4, "rescheduled after every slot");
    assert.strictEqual(timers[3].ms, 19 * 3600 * 1000, "after 15:00 → tomorrow 10:00");
    lr.stopScheduler(() => {});
    assert.deepStrictEqual(lr.schedulerState(), { running: false, hasTimer: false, refed: false });
    lr.resetMemo();
  });
  await test("scheduler with real timers: handle is unref'd and fully cleared by stopScheduler()", () => {
    lr.startScheduler({ catchUp: false, log: () => {}, generate: async () => ({ created: 0 }) });
    const st = lr.schedulerState();
    assert.strictEqual(st.running, true);
    assert.strictEqual(st.hasTimer, true);
    assert.strictEqual(st.refed, false, "unref'd");
    lr.stopScheduler();
    assert.deepStrictEqual(lr.schedulerState(), { running: false, hasTimer: false, refed: false });
  });

  console.log("Recipients (like permissions)");
  await test("roles and/or users; Super Admin always; others never", () => {
    const users = [
      { id: 1, roles: ["super_admin"] },
      { id: 2, roles: ["finance"] },
      { id: 3, roles: ["hr"] },
      { id: 4, roles: ["operational", "finance"] },
      { id: 5, roles: [] },
    ];
    const ids = (list) => [...lr.resolveRecipients(list, users)].sort();
    assert.deepStrictEqual(ids({ roleNames: ["finance"], userIds: [] }), [1, 2, 4]);
    assert.deepStrictEqual(ids({ roleNames: [], userIds: [3] }), [1, 3]);
    assert.deepStrictEqual(ids({ roleNames: ["finance"], userIds: [5] }), [1, 2, 4, 5]);
    assert.deepStrictEqual(ids({ roleNames: [], userIds: [] }), [1], "nobody configured → only Super Admins");
  });
  await test("asset uses its own list when custom, else the global default", () => {
    const own = new Map([[7, { roleNames: ["hr"], userIds: [] }]]);
    const def = { roleNames: ["finance"], userIds: [] };
    assert.deepStrictEqual(lr.effectiveList({ id: 7, recipient_mode: "custom" }, own, def).roleNames, ["hr"]);
    assert.deepStrictEqual(lr.effectiveList({ id: 7, recipient_mode: "default" }, own, def).roleNames, ["finance"]);
    assert.deepStrictEqual(lr.effectiveList({ id: 8, recipient_mode: "custom" }, own, def), { roleNames: [], userIds: [] }, "custom without rows → nobody but Super Admins");
  });

  console.log("Registry, migration, audit");
  await test("permission keys + migration 018 (unique idempotency key, permissions seeded)", () => {
    assert.ok(PERMISSION_KEYS.includes("asset_management.view") && PERMISSION_KEYS.includes("asset_management.manage"));
    assert.strictEqual(MODULE_LABELS.asset_management, "Asset Management");
    const sql = fs.readFileSync(path.join(__dirname, "..", "database", "migrations", "018_assets_lease_reminders.sql"), "utf8");
    assert.ok(/UNIQUE KEY `uq_lease_reminder` \(`asset_id`, `user_id`, `due_date`, `reminder_day`, `slot`\)/.test(sql));
    assert.ok(/ENUM\('login','10:00','12:00','15:00'\)/.test(sql));
    assert.ok(/'asset_management\.view'/.test(sql) && /'asset_management\.manage'/.test(sql));
    const rb = fs.readFileSync(path.join(__dirname, "..", "database", "migrations", "018_rollback.sql"), "utf8");
    assert.ok(/DROP TABLE IF EXISTS `asset_lease_reminders`/.test(rb));
  });
  await test("audit: asset.* belongs to Asset Management with readable descriptions", () => {
    for (const a of ["asset.created", "asset.updated", "asset.deleted", "asset.default_recipients_updated"]) assert.strictEqual(moduleOf(a), "asset_management", a);
    assert.strictEqual(describe("asset.created", { label: "PT Maju - Mobil", ownership: "sewa" }), 'Created asset "PT Maju - Mobil" (Sewa)');
    assert.strictEqual(describe("asset.updated", { label: "PT Maju - Mobil", fields: ["end_date", "recipients"] }), 'Updated asset "PT Maju - Mobil" (end_date, recipients)');
    assert.strictEqual(describe("asset.deleted", { label: "CV Gudang - Gudang" }), 'Deleted asset "CV Gudang - Gudang"');
    assert.strictEqual(describe("asset.default_recipients_updated", { roles: ["finance"], users: [] }), "Changed default lease reminder recipients (roles: finance; users: none)");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
