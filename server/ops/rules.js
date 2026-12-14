"use strict";

/**
 * Ops SLA check — pure rules (no DB), unit-tested in tests/test-ops.js.
 *
 * SLA (days) = reference date - Tgl. Over SLA (External)
 *   negative = days left, 0 = due today, positive = days late.
 *   Reference date = today in WIB, or the cutoff date chosen for the list.
 *   This is the exporter's own formula: in the LPB export of 8 Dec 2026 all
 *   14,937 open parcels satisfy "Tgl. Over SLA + Over SLA = 8 Dec 2026". For
 *   FINISHED parcels the exported number is frozen at the final-status date,
 *   so the exported "Over SLA" is never used as it stands.
 *   Fallback, only when the date is empty / unreadable: exported Over SLA +
 *   (reference date - export date), and only for parcels still open. Nothing
 *   usable → null → "incomplete", never a guessed 0.
 *
 * Result per resi, first match wins:
 *   not_found     not in the imported data
 *   mismatch      belongs to another wilayah (Garut list, Tasikmalaya resi), or
 *                 is held by another LAST MILE gerai than the one chosen
 *   done          already DLV / RTS / BROKEN: nothing left to deliver
 *   incomplete    no usable SLA date, or no destination to compare
 *   must_deliver  SLA 0, 1, 2
 *   can_pending   SLA -3, -2, -1
 *   out_of_range  later than 2 ("late") or earlier than -3 ("early")
 */

const DAY_MS = 86400000;
const STATUSES = ["must_deliver", "can_pending", "out_of_range", "mismatch", "done", "incomplete", "not_found"];

// --- dates (calendar days as "YYYY-MM-DD") --------------------------------------------

function isoOf(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (y < 2000 || y > 2100 || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
}
const dayNumber = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const addDays = (iso, n) => new Date((dayNumber(iso) + n) * DAY_MS).toISOString().slice(0, 10);

/** Today's calendar day in WIB (GMT+7), whatever zone the server runs in. */
const todayWib = (now = Date.now()) => new Date(now + 7 * 3600000).toISOString().slice(0, 10);

const SLASH_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T].*)?$/;

/**
 * Month/day order of a file, from ALL its dates: a part above 12 can only be a
 * day. The LPB export is M/D/Y, also used when nothing decides.
 * @returns {"MDY"|"DMY"|null} null = the file mixes both orders
 */
function detectDateOrder(values) {
  let mdy = false;
  let dmy = false;
  for (const v of values) {
    const m = SLASH_DATE.exec(String(v === null || v === undefined ? "" : v).trim());
    if (!m) continue;
    if (Number(m[2]) > 12) mdy = true;
    if (Number(m[1]) > 12) dmy = true;
  }
  if (mdy && dmy) return null;
  return dmy ? "DMY" : "MDY";
}

/** Text date (ISO or slashes in the file's order) or Excel serial → "YYYY-MM-DD" | null. */
function parseDate(value, order = "MDY") {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value > 20000 && value < 80000 ? addDays("1899-12-30", Math.floor(value)) : null;
  const s = String(value).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/.exec(s);
  if (m) return isoOf(+m[1], +m[2], +m[3]);
  m = SLASH_DATE.exec(s);
  if (m) return order === "DMY" ? isoOf(+m[3], +m[2], +m[1]) : isoOf(+m[3], +m[1], +m[2]);
  return null;
}

/** Whole number or null ("NULL", "", "x" → null). */
function parseInteger(value) {
  const s = String(value === null || value === undefined ? "" : value).trim();
  return /^[+-]?\d{1,4}$/.test(s) ? Number(s) : null;
}

/** @returns {number|null} see the formula at the top */
function computeSla({ dueDate, overSla = null, snapshotDate = null, finalStatus = null }, referenceDate) {
  if (!referenceDate) return null;
  if (dueDate) return dayNumber(referenceDate) - dayNumber(dueDate);
  if (overSla !== null && snapshotDate && !finalStatus) return overSla + dayNumber(referenceDate) - dayNumber(snapshotDate);
  return null;
}

// --- resi -------------------------------------------------------------------------------

/** Comparison key: digits without leading zeros; null when it is not a resi. */
function resiKey(value) {
  const s = String(value === null || value === undefined ? "" : value).trim();
  if (!/^\d{8,20}$/.test(s)) return null; // also refuses "4.68936E+11": those digits are lost
  const key = s.replace(/^0+/, "");
  return key.length >= 8 ? key : null;
}

/** Typed / pasted text → unique resi + what was refused. Separators: line, space, comma, ; tab. */
function parseResiText(text) {
  const items = new Map();
  const invalid = [];
  let duplicates = 0;
  for (const token of String(text || "").split(/[\s,;]+/)) {
    if (!token) continue;
    const key = resiKey(token);
    if (!key) invalid.push(token.slice(0, 40));
    else if (items.has(key)) duplicates++;
    else items.set(key, token);
  }
  return { items: [...items].map(([key, resi]) => ({ key, resi })), invalid, duplicates };
}

// --- place --------------------------------------------------------------------------------

const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const codeOf = (s) => String(s || "").trim().toUpperCase();

/** Wilayah a resi belongs to: Perwakilan = DEST CODE, else the name inside Tujuan Kota ("Kab. Garut"). */
function wilayahOfResi(row, wilayah) {
  const code = codeOf(row.perwakilan);
  if (code) return wilayah.find((w) => codeOf(w.dest_code) === code) || null;
  const kota = keyOf(row.tujuan_kota);
  return kota ? wilayah.find((w) => keyOf(w.name) && kota.includes(keyOf(w.name))) || null : null;
}

/**
 * @param row    imported resi data
 * @param place  { wilayah, hub } chosen for the list (hub optional)
 * @param refs   { wilayah: [...], hubs: [...] }
 * @returns {{ match: true|false|null, reason, place }} null = the data names no destination
 */
function checkPlace(row, place, refs) {
  const own = wilayahOfResi(row, refs.wilayah);
  const label = own ? own.name : codeOf(row.perwakilan) || String(row.tujuan_kota || "").trim() || null;
  if (!label) return { match: null, reason: "no_place", place: null };
  if (!own || Number(own.id) !== Number(place.wilayah.id)) return { match: false, reason: "wilayah", place: label };
  if (place.hub) {
    // Only another LAST MILE gerai is a contradiction: sortation and transit hubs are on the way.
    const last = refs.hubs.find((h) => keyOf(h.hub) === keyOf(row.gerai_terakhir));
    if (last && codeOf(last.hub_type) === "LAST MILE" && Number(last.id) !== Number(place.hub.id)) {
      return { match: false, reason: "hub", place: last.hub };
    }
  }
  return { match: true, reason: null, place: label };
}

// --- result ---------------------------------------------------------------------------------

/** Action for an SLA number alone. */
function slaAction(sla) {
  if (sla === null || sla === undefined) return { status: "incomplete", reason: "no_sla" };
  if (sla >= 0 && sla <= 2) return { status: "must_deliver", reason: null };
  if (sla >= -3 && sla <= -1) return { status: "can_pending", reason: null };
  return { status: "out_of_range", reason: sla > 2 ? "late" : "early" };
}

/** Full check of one resi. @returns {{ status, reason, sla, place }} */
function checkResi(row, { place, referenceDate, refs }) {
  if (!row) return { status: "not_found", reason: null, sla: null, place: null };
  const sla = computeSla({ dueDate: row.due_date, overSla: row.over_sla, snapshotDate: row.snapshot_date, finalStatus: row.final_status }, referenceDate);
  const p = checkPlace(row, place, refs);
  if (p.match === false) return { status: "mismatch", reason: p.reason, sla, place: p.place };
  if (row.final_status) return { status: "done", reason: null, sla, place: p.place };
  if (p.match === null) return { status: "incomplete", reason: p.reason, sla, place: null };
  return { ...slaAction(sla), sla, place: p.place };
}

module.exports = {
  STATUSES, todayWib, addDays, dayNumber, detectDateOrder, parseDate, parseInteger, computeSla,
  resiKey, parseResiText, wilayahOfResi, checkPlace, slaAction, checkResi,
};
