"use strict";

/**
 * Volume, Tier & Custom Data Analyzer — pure rules (unit-tested in
 * tests/test-volume.js). No I/O here.
 *
 *  - Weight tiers are DYNAMIC (server/volume/tiers.js, table volume_settings):
 *    a list of "1-2", "3", "8+" … rules on "Berat" (the charged weight).
 *    The aggregates keep Berat itself as a key, so a changed tier list is
 *    applied by the next query — every pivot / chart / export is recomputed
 *    without any raw row.
 *      empty / 0 / negative / not a number → invalid bucket
 *      a valid Berat outside every tier       → unmatched bucket
 *    Grand Total = every tier + invalid + unmatched (auditable).
 *  - Period = YYYY-MM of "Tgl. Transaksi" (default) or "Tgl. Manifest".
 *  - Dimensions: the LPB columns that can be grouped / filtered. Only these
 *    (plus Berat and the volume measures) are ever kept — never No Resi,
 *    Pengirim, Penerima, Telp, Alamat or any other personal data.
 *  - Measures: number of resi, Berat, Berat Volume, Total Biaya.
 */

const INVALID_TIER = "t_invalid";
const UNMATCHED_TIER = "t_unmatched";
const MAX_TIERS = 100;

/** Groupable LPB columns: key = volume_aggregates column. */
const DIMENSIONS = Object.freeze([
  { key: "asal_kota", header: "Asal Kota" },
  { key: "tujuan_kota", header: "Tujuan Kota" },
  { key: "tujuan_kecamatan", header: "Tujuan Kecamatan" },
  { key: "zona", header: "Zona Tujuan" },
  { key: "layanan", header: "Layanan" },
  { key: "gerai_manifest", header: "Gerai Manifest" },
  { key: "gerai_terakhir", header: "Gerai Terakhir" },
  { key: "status_sla", header: "Status SLA" },
  { key: "final_status", header: "Final Status Public" },
  { key: "last_status", header: "Last Status" },
  { key: "cod", header: "Cod" },
  { key: "partner", header: "Partner" },
  { key: "stage", header: "Stage" },
]);
const DIMENSION_KEYS = DIMENSIONS.map((d) => d.key);
/** Virtual dimensions (not text columns of volume_aggregates). */
const VIRTUAL_DIMENSIONS = Object.freeze(["period", "wilayah", "berat"]);

/** Stored measures of one aggregate row (after the dimensions + Berat). */
const MEASURES = Object.freeze([
  "rows_total", "sum_berat_volume", "sum_total_biaya",
]);
const M = Object.fromEntries(MEASURES.map((k, i) => [k, i]));

/**
 * Fixed metrics (pivot / export columns). `sql` is an aggregate over
 * volume_aggregates (alias a) — fixed strings, never user input. The tier
 * metrics ("tier:<id>", t_invalid, t_unmatched) are built from the tier list
 * in query.js.
 */
const STATIC_METRICS = Object.freeze([
  { key: "grand_total", sql: "SUM(a.rows_total)", kind: "int" },
  { key: "sum_berat", sql: "SUM(a.berat * a.rows_total)", kind: "dec" },
  { key: "avg_berat", sql: "ROUND(SUM(a.berat * a.rows_total) / NULLIF(SUM(CASE WHEN a.berat IS NOT NULL THEN a.rows_total ELSE 0 END), 0), 2)", kind: "dec" },
  { key: "sum_berat_volume", sql: "SUM(a.sum_berat_volume)", kind: "dec" },
  { key: "sum_total_biaya", sql: "SUM(a.sum_total_biaya)", kind: "dec" },
]);
const STATIC_METRIC_KEYS = STATIC_METRICS.map((m) => m.key);
/** Metric key of a tier. */
const tierKey = (tier) => `tier:${tier.id}`;
const isTierKey = (k) => /^tier:[0-9.+-]+$/.test(String(k));

/**
 * Chart types of the analyzer (src/lib/volume.ts chartMatrix decides which are
 * available for a selection; a preset / the draft decides which are shown):
 *   trend line per month (+ average anchor) · compare one line per wilayah (normal / % share)
 *   bar · donut (share, < 3 % folded into "Lainnya") · combo bars + line (two panels, one X axis)
 *   topn horizontal Top-N of a many-valued field · mix 100 % stacked tier mix
 *   cross stacked field 1 × field 2 (Zona × Status SLA) · histogram Berat buckets · wilayah grid per wilayah
 */
const CHART_TYPES = Object.freeze(["trend", "compare", "bar", "donut", "combo", "topn", "mix", "cross", "histogram", "wilayah"]);

/** Ready-made selections (the "Preset" part of the field picker). "tiers" = every tier bucket; charts = the charts shown. */
const BUILTIN_PRESETS = Object.freeze([
  { key: "tier_monthly", groupBy: ["period"], metrics: ["tiers", "grand_total"], charts: ["trend", "mix", "bar", "donut", "compare", "wilayah"] },
  { key: "tier_by_tujuan", groupBy: ["tujuan_kota"], metrics: ["tiers", "grand_total"], charts: ["topn", "bar", "donut", "trend"] },
  { key: "volume_by_gerai", groupBy: ["gerai_manifest"], metrics: ["grand_total", "sum_berat_volume", "sum_total_biaya"], charts: ["topn", "combo"] },
  { key: "sla_by_zona", groupBy: ["zona", "status_sla"], metrics: ["grand_total"], charts: ["cross", "bar"] },
  { key: "weight_distribution", groupBy: ["berat"], metrics: ["tiers", "grand_total"], charts: ["bar", "donut", "mix", "histogram"] },
]);
/** A chart list from a preset / request: known types only, in the fixed order; missing = every type. */
function normalizeCharts(list) {
  if (!Array.isArray(list)) return [...CHART_TYPES];
  const wanted = new Set(list.map(String));
  return CHART_TYPES.filter((t) => wanted.has(t));
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/**
 * Number of an LPB cell: 3, "3", "2,5", "1.234,5", " 7 " → number; "", "-",
 * "abc", null → null.
 */
function parseNumber(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "object" && v && "result" in v) return parseNumber(v.result); // formula cell
  let s = String(v).trim().replace(/\s+/g, "");
  if (!s) return null;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^-?\d+,\d+$/.test(s)) s = s.replace(",", ".");
  else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  if (!/^-?(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const round2 = (n) => Math.round(n * 100) / 100;

/** Berat key of a row: a positive number (2 decimals) or null (= invalid). */
function beratOf(v) {
  const n = parseNumber(v);
  if (n === null || !(n > 0)) return null;
  const r = round2(n);
  return r > 0 && r < 1e8 ? r : null;
}

// ---------------------------------------------------------------------------
// Dynamic tiers
// ---------------------------------------------------------------------------

const fmt = (n) => String(round2(n)).replace(/\.0+$/, "");

/**
 * One tier expression → { id, label, min, max } (max null = open "8+").
 *   "1-2" "1 - 2" "1–2 kg" → 1 ≤ Berat ≤ 2;  "3" → Berat = 3;  "8+" / ">=8" → Berat ≥ 8
 * Decimals with "." or ",". Returns { error } when it is not a tier.
 */
function parseTier(text) {
  const raw = String(text === undefined || text === null ? "" : text).trim();
  const s = raw.toLowerCase().replace(/kg/g, "").replace(/,/g, ".").replace(/[–—]/g, "-").replace(/\s+/g, "");
  if (!s) return { error: "empty", text: raw };
  const N = "(\\d+(?:\\.\\d+)?)";
  let m;
  let min;
  let max;
  if ((m = new RegExp(`^${N}-${N}$`).exec(s))) {
    min = Number(m[1]);
    max = Number(m[2]);
  } else if ((m = new RegExp(`^(?:${N}\\+|>=${N}|≥${N})$`).exec(s))) {
    min = Number(m[1] || m[2] || m[3]);
    max = null;
  } else if ((m = new RegExp(`^${N}$`).exec(s))) {
    min = Number(m[1]);
    max = min;
  } else return { error: "format", text: raw };
  if (!(min > 0)) return { error: "min", text: raw };
  if (max !== null && max < min) return { error: "order", text: raw };
  if (min >= 1e8 || (max !== null && max >= 1e8)) return { error: "format", text: raw };
  min = round2(min);
  max = max === null ? null : round2(max);
  const id = max === null ? `${fmt(min)}+` : max === min ? fmt(min) : `${fmt(min)}-${fmt(max)}`;
  return { id, label: `${id} KG`, min, max };
}

/** Do two tiers share a Berat value? */
function overlaps(a, b) {
  const aMax = a.max === null ? Infinity : a.max;
  const bMax = b.max === null ? Infinity : b.max;
  return a.min <= bMax && b.min <= aMax;
}

/**
 * Validate a whole tier list (array of strings or { id|text|min,max }).
 * Returns { ok: true, tiers } sorted by min, or { ok: false, errors } where an
 * error is { code: "empty"|"format"|"min"|"order"|"overlap"|"duplicate"|"none"|"too_many", text, other? }.
 */
function validateTiers(input) {
  const list = Array.isArray(input) ? input : [];
  const errors = [];
  if (!list.length) return { ok: false, errors: [{ code: "none" }] };
  if (list.length > MAX_TIERS) return { ok: false, errors: [{ code: "too_many", max: MAX_TIERS }] };
  const tiers = [];
  for (const item of list) {
    const text = item && typeof item === "object" ? (item.text !== undefined ? item.text : item.id) : item;
    const t = parseTier(text);
    if (t.error) errors.push({ code: t.error, text: t.text });
    else tiers.push(t);
  }
  tiers.sort((a, b) => a.min - b.min || (a.max === null ? Infinity : a.max) - (b.max === null ? Infinity : b.max));
  for (let i = 0; i < tiers.length; i++) {
    for (let j = i + 1; j < tiers.length; j++) {
      if (tiers[i].id === tiers[j].id) errors.push({ code: "duplicate", text: tiers[i].id });
      else if (overlaps(tiers[i], tiers[j])) errors.push({ code: "overlap", text: tiers[i].id, other: tiers[j].id });
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, tiers };
}

/** Default tier list (the business buckets before dynamic tiers). */
const DEFAULT_TIERS = Object.freeze(validateTiers(["1-4", "5", "6-10", "11-20", "21+"]).tiers);

/** Bucket key of a Berat value for a tier list (pure, used by tests / previews). */
function bucketOf(berat, tiers) {
  const b = beratOf(berat);
  if (b === null) return INVALID_TIER;
  const t = tiers.find((x) => b >= x.min && (x.max === null || b <= x.max));
  return t ? tierKey(t) : UNMATCHED_TIER;
}

/** "Description" of a tier list for audit / messages: "1-4, 5, 6-10, 21+". */
const tiersText = (tiers) => (tiers || []).map((t) => t.id).join(", ");

// ---------------------------------------------------------------------------
// Dates, cells, header
// ---------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, "0");
const validYmd = (y, m, d) => y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31;

/** Excel serial (1900 system) → { y, m, d } (UTC). */
function fromSerial(n) {
  if (!(n > 20000 && n < 80000)) return null; // ~1954 … 2119
  const dt = new Date(Math.round((n - 25569) * 86400000));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

/**
 * Date of an LPB cell → "YYYY-MM-DD" or null.
 *   Excel serial (46327 = 2026-11-01), Date, "2026-11-01[ …]", "12/6/2026 15:53"
 *   (the LPB CSV export: month/day/year; a first part > 12 is read as
 *   day/month), "06-12-2026" (day-month-year).
 */
function parseLpbDate(v) {
  if (v === null || v === undefined || v === "") return null;
  let p = null;
  if (v instanceof Date) {
    if (!Number.isNaN(v.getTime())) p = { y: v.getUTCFullYear(), m: v.getUTCMonth() + 1, d: v.getUTCDate() };
  } else if (typeof v === "number") {
    p = fromSerial(v);
  } else if (typeof v === "object" && "result" in v) {
    return parseLpbDate(v.result);
  } else {
    const s = String(v).trim();
    let m;
    if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) p = { y: +m[1], m: +m[2], d: +m[3] };
    else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s))) {
      const a = +m[1];
      const b = +m[2];
      p = a > 12 ? { y: +m[3], m: b, d: a } : { y: +m[3], m: a, d: b };
    } else if ((m = /^(\d{1,2})-(\d{1,2})-(\d{4})/.exec(s))) p = { y: +m[3], m: +m[2], d: +m[1] };
    else if (/^\d+(\.\d+)?$/.test(s)) p = fromSerial(Number(s));
  }
  if (!p || !validYmd(p.y, p.m, p.d)) return null;
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const isPeriod = (s) => PERIOD_RE.test(String(s || ""));

/** Text of a dimension cell: trimmed, single spaces, at most 100 chars. */
function dimValue(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object" && !(v instanceof Date)) {
    if ("result" in v) return dimValue(v.result);
    if (Array.isArray(v.richText)) return dimValue(v.richText.map((r) => r.text).join(""));
    if ("text" in v) return dimValue(v.text);
  }
  return String(v).replace(/\s+/g, " ").trim().slice(0, 100);
}

/** "Tgl. Transaksi" → "tgltransaksi". */
const headerKey = (h) => dimValue(h).toLowerCase().replace(/[^a-z0-9]/g, "");

const COLUMNS = Object.freeze({
  resi: "noresi",
  transaksi: "tgltransaksi",
  manifest: "tglmanifest",
  perwakilan: "perwakilan",
  berat: "berat",
  beratVolume: "beratvolume",
  totalBiaya: "totalbiaya",
});

/**
 * Header row → column indexes. Returns { ok, index, missing } where missing
 * lists the required headers that are not there.
 */
function mapHeader(values, dateBasis = "transaksi") {
  const pos = new Map();
  (values || []).forEach((h, i) => {
    const k = headerKey(h);
    if (k && !pos.has(k)) pos.set(k, i);
  });
  const at = (k) => (pos.has(k) ? pos.get(k) : -1);
  const index = {};
  for (const [name, k] of Object.entries(COLUMNS)) index[name] = at(k);
  index.dims = DIMENSIONS.map((d) => at(headerKey(d.header)));
  const dateCol = dateBasis === "manifest" ? "manifest" : "transaksi";
  index.date = index[dateCol];
  const missing = [];
  if (index.resi < 0) missing.push("No Resi");
  if (index.berat < 0) missing.push("Berat");
  if (index.date < 0) missing.push(dateCol === "manifest" ? "Tgl. Manifest" : "Tgl. Transaksi");
  return { ok: missing.length === 0, index, missing };
}

/** Does this row look like the LPB header? */
function looksLikeHeader(values) {
  const keys = new Set((values || []).map(headerKey));
  return keys.has(COLUMNS.resi) && keys.has(COLUMNS.berat);
}

// ---------------------------------------------------------------------------
// Aggregator (runs in the worker; memory = number of distinct groups)
// ---------------------------------------------------------------------------

const SEP = "\u0001";
const SCI_RESI = /^\d+(\.\d+)?e[+-]?\d+$/i;

class VolumeAggregator {
  /**
   * @param {{ dateBasis?: "transaksi"|"manifest", maxGroups?: number }} opts
   *   maxGroups: distinct (fields + Berat) combinations allowed per period (guards memory).
   */
  constructor({ dateBasis = "transaksi", maxGroups = 250000 } = {}) {
    this.dateBasis = dateBasis === "manifest" ? "manifest" : "transaksi";
    this.maxGroups = maxGroups;
    this.index = null;
    this.periods = new Map(); // period → { groups: Map, rows, invalid, dateMin, dateMax }
    this.seen = new Set(); // No Resi of this file (duplicates counted once)
    this.counts = { rows: 0, blank: 0, duplicate: 0, noDate: 0, invalid: 0, lossyResi: 0 };
    this.perwakilan = new Map();
  }

  /** Feed a row (array of cell values, 0-based). Returns false while no header was found. */
  push(values) {
    if (!this.index) {
      if (!looksLikeHeader(values)) return false;
      const h = mapHeader(values, this.dateBasis);
      if (!h.ok) {
        const err = new Error(`Missing column(s): ${h.missing.join(", ")}.`);
        err.code = "COLUMNS_MISSING";
        err.details = { missing: h.missing };
        throw err;
      }
      this.index = h.index;
      return true;
    }
    const ix = this.index;
    const resi = dimValue(values[ix.resi]);
    if (!resi) {
      this.counts.blank++; // trailing / empty rows of the export
      return true;
    }
    // A resi saved by Excel as "9.99E+11" lost its digits: different shipments
    // look the same, so such rows are never treated as duplicates (counted).
    if (SCI_RESI.test(resi)) this.counts.lossyResi++;
    else if (this.seen.has(resi)) {
      this.counts.duplicate++;
      return true;
    } else this.seen.add(resi);
    const date = parseLpbDate(values[ix.date]);
    if (!date) {
      this.counts.noDate++;
      return true;
    }
    this.counts.rows++;
    if (ix.perwakilan >= 0) {
      const pw = dimValue(values[ix.perwakilan]).toUpperCase();
      this.perwakilan.set(pw, (this.perwakilan.get(pw) || 0) + 1);
    }
    const period = date.slice(0, 7);
    let p = this.periods.get(period);
    if (!p) {
      p = { groups: new Map(), rows: 0, invalid: 0, dateMin: date, dateMax: date };
      this.periods.set(period, p);
    }
    p.rows++;
    if (date < p.dateMin) p.dateMin = date;
    if (date > p.dateMax) p.dateMax = date;

    const berat = beratOf(values[ix.berat]);
    if (berat === null) {
      this.counts.invalid++;
      p.invalid++;
    }
    const dims = ix.dims.map((i) => (i >= 0 ? dimValue(values[i]) : ""));
    const key = `${dims.join(SEP)}${SEP}${berat === null ? "" : berat}`;
    let g = p.groups.get(key);
    if (!g) {
      if (p.groups.size >= this.maxGroups) {
        const err = new Error(`Too many distinct combinations in ${period} (more than ${this.maxGroups}).`);
        err.code = "TOO_MANY_GROUPS";
        throw err;
      }
      g = { dims, berat, m: new Array(MEASURES.length).fill(0) };
      p.groups.set(key, g);
    }
    const m = g.m;
    m[M.rows_total]++;
    const vol = ix.beratVolume >= 0 ? parseNumber(values[ix.beratVolume]) : null;
    if (vol !== null && vol > 0) m[M.sum_berat_volume] += vol;
    if (ix.totalBiaya >= 0) {
      const b = parseNumber(values[ix.totalBiaya]);
      if (b !== null) m[M.sum_total_biaya] += b;
    }
    return true;
  }

  /** Plain result (sent from the worker to the server process): [ ...dims, berat|null, ...measures ]. */
  result() {
    if (!this.index) {
      const err = new Error("The LPB header row (No Resi, Berat, …) was not found.");
      err.code = "HEADER_NOT_FOUND";
      throw err;
    }
    const decimals = new Set([M.sum_berat_volume, M.sum_total_biaya]);
    const periods = [...this.periods.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([period, p]) => {
      const groups = [];
      for (const g of p.groups.values()) groups.push([...g.dims, g.berat, ...g.m.map((v, i) => (decimals.has(i) ? round2(v) : v))]);
      return { period, rows: p.rows, invalid: p.invalid, dateMin: p.dateMin, dateMax: p.dateMax, groups };
    });
    return {
      counts: { ...this.counts },
      perwakilan: Object.fromEntries([...this.perwakilan.entries()].sort((a, b) => b[1] - a[1])),
      periods,
    };
  }
}

/**
 * Wilayah check: the most common Perwakilan of the file must be the dest code
 * of the chosen wilayah (TSI → Tasikmalaya). Returns null when fine (or not
 * checkable), else { expected, found }.
 */
function perwakilanMismatch(perwakilan, destCode) {
  const code = String(destCode || "").trim().toUpperCase();
  const entries = Object.entries(perwakilan || {}).filter(([k]) => k);
  if (!code || !entries.length) return null;
  const [top] = entries.sort((a, b) => b[1] - a[1])[0];
  return top === code ? null : { expected: code, found: top };
}

module.exports = {
  INVALID_TIER,
  UNMATCHED_TIER,
  MAX_TIERS,
  DIMENSIONS,
  DIMENSION_KEYS,
  VIRTUAL_DIMENSIONS,
  MEASURES,
  STATIC_METRICS,
  STATIC_METRIC_KEYS,
  BUILTIN_PRESETS,
  CHART_TYPES,
  normalizeCharts,
  DEFAULT_TIERS,
  tierKey,
  isTierKey,
  parseNumber,
  beratOf,
  parseTier,
  validateTiers,
  bucketOf,
  tiersText,
  parseLpbDate,
  isPeriod,
  dimValue,
  headerKey,
  mapHeader,
  looksLikeHeader,
  VolumeAggregator,
  perwakilanMismatch,
};
