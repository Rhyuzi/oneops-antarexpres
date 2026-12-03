"use strict";

/**
 * Hold Pembayaran — pure rules (no DB), unit-tested in tests/test-employee-detail.js.
 *
 * An employee with an ACTIVE hold (fraud / problem) is blocked from EVERY
 * payment until somebody with employee.payment_hold releases it.
 * paymentStatus() is the single rule every payment flow uses:
 *   held        active hold → never paid automatically
 *   incomplete  no submitted self-service details (no bank account) or the
 *               form was reopened for a correction
 *   payable     details submitted, no hold
 */

const { clean } = require("./rules");

const HOLD_CATEGORIES = ["fraud", "operational", "finance", "other"];
const MIN_REASON = 10;
const MAX_REASON = 1000;

/** @returns {{ value: { category, reason }, errors: { field: CODE } }} */
function validateHold(input) {
  const i = input || {};
  const errors = {};
  const category = String(i.category || "").trim().toLowerCase();
  if (!category) errors.category = "REQUIRED";
  else if (!HOLD_CATEGORIES.includes(category)) errors.category = "INVALID";
  const reason = clean(i.reason, MAX_REASON + 100);
  if (!reason) errors.reason = "REQUIRED";
  else if (reason.length < MIN_REASON) errors.reason = "TOO_SHORT";
  else if (reason.length > MAX_REASON) errors.reason = "TOO_LONG";
  return { value: { category, reason }, errors };
}

/** Releasing needs a note too (who approved / why it is safe to pay again). */
function validateRelease(input) {
  const note = clean((input || {}).note, MAX_REASON + 100);
  const errors = {};
  if (!note) errors.note = "REQUIRED";
  else if (note.length < MIN_REASON) errors.note = "TOO_SHORT";
  else if (note.length > MAX_REASON) errors.note = "TOO_LONG";
  return { value: { note }, errors };
}

/**
 * Payment status of one employee row.
 * row = { hold_id?: number|null, detail_submitted_at?: string|null, detail_reopened_at?: string|null }
 */
function paymentStatus(row) {
  if (row && row.hold_id) return "held";
  if (!row || !row.detail_submitted_at || row.detail_reopened_at) return "incomplete";
  return "payable";
}

module.exports = { HOLD_CATEGORIES, MIN_REASON, MAX_REASON, validateHold, validateRelease, paymentStatus };
