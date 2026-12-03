"use strict";

/**
 * Insentif — pure calculation rules (no DB, no Excel). Unit-tested in
 * tests/test-incentive.js against the sample workbook when it is present.
 *
 * KPI matrix = the MATRICS sheet: per component TIER 1 … TIER n, each with a
 * condition and a FEE; the last tier is "everything else" (no limit, fee 0
 * in the template). Defaults:
 *   SLA_PERFORMANCE       T1 ≥ 96.00% 800.000 · T2 > 95.00% - ≤95.99% 300.000 · T3 < 95.99% 0
 *   COD_TRANSFERRED_RATE  T1 100.00% 200.000 · T2 ≤ 99.99% 0
 *   FAILED_DELIVERY_RATE  T1 ≤ 1.00% 250.000 · T2 > 1.00% - ≤1.50% 100.000 · T3 < 1.50% 0
 *   BACKLOG_RATE          T1 ≤ 1.50% 250.000 · T2 > 1.50% - ≤2.25% 100.000 · T3 < 2.25% 0
 *   Gate: components other than SLA are paid only when SLA ≥ 95%.
 * BOBOT NILAI (BREAKDOWN sheet only, not part of MATRICS): tier 1 = the
 * component bobot (SLA 35%, COD 20%, FD 25%, BACKLOG 20%), tier 2 = half,
 * a tier with fee 0 = 0 — exactly the values of the BREAKDOWN sample.
 *
 * INSENTIF sheet per gerai:
 *   INSENTIF COORD   area scheme 'kpi' → TOTAL INSENTIF of the KPI breakdown,
 *                    area scheme 'sla' → SLA tiers (≥ 96% 1.500.000 · ≥ 95% 700.000 · else 0)
 *   INSENTIF ASSCORD gerai with an assistant coordinator → the SLA component fee
 *   INSENTIF COD     COD_TRANSFERRED_RATE = 100% and SLA ≥ gate → 150.000
 *   DISTRIC COORD    per coordinator: SLA ≥ tier1_min → tier1_amount, ≥ tier2_min → tier2_amount
 * Rates are compared as written in the KPI file (4 decimals); no re-normalisation.
 */

const COMPONENTS = ["sla", "cod", "fd", "backlog"];
const COMPONENT_LABEL = {
  sla: "SLA_PERFORMANCE",
  cod: "COD_TRANSFERRED_RATE",
  fd: "FAILED_DELIVERY_RATE",
  backlog: "BACKLOG_RATE",
};

/** Number of tiers per component, as in the MATRICS sheet (last tier = no limit). */
const TIER_COUNT = { sla: 3, cod: 2, fd: 3, backlog: 3 };
/** Component bobot (BOBOT NILAI of tier 1 in BREAKDOWN). Not part of MATRICS. */
const COMPONENT_WEIGHT = { sla: 0.35, cod: 0.2, fd: 0.25, backlog: 0.2 };

const DEFAULT_MATRIX = Object.freeze({
  components: {
    sla: { direction: "higher", tiers: [{ limit: 0.96, fee: 800000 }, { limit: 0.95, fee: 300000 }, { limit: null, fee: 0 }] },
    cod: { direction: "higher", tiers: [{ limit: 1, fee: 200000 }, { limit: null, fee: 0 }] },
    fd: { direction: "lower", tiers: [{ limit: 0.01, fee: 250000 }, { limit: 0.015, fee: 100000 }, { limit: null, fee: 0 }] },
    backlog: { direction: "lower", tiers: [{ limit: 0.015, fee: 250000 }, { limit: 0.0225, fee: 100000 }, { limit: null, fee: 0 }] },
  },
  gateMinSla: 0.95,
  slaScheme: [{ min: 0.96, amount: 1500000 }, { min: 0.95, amount: 700000 }],
  cod: { minRate: 1, amount: 150000 },
  district: [{ min: 0.96, amount: 150000 }, { min: 0.95, amount: 100000 }],
  notes: ["NOTES : KOMPONEN SELAIN PERFORMANCE SLA AKAN DIBAYARKAN APABILA KPI MENCAPAI MINIMUM 95%, JIKA DIBAWAH ITU MAKA KOMPONEN LAINNYA TIDAK AKAN DIBAYAR"],
});

class IncentiveError extends Error {
  constructor(message, status = 400, code = "INVALID") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 4-decimal rates compared without float noise (0.9600000001 ≥ 0.96). */
const q = (v) => Math.round(Number(v) * 1e6) / 1e6;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const clone = (o) => JSON.parse(JSON.stringify(o));

/**
 * Validates / completes a matrix (defaults for anything missing). Throws
 * IncentiveError for invalid numbers. Pure.
 */
function normalizeMatrix(input) {
  const base = clone(DEFAULT_MATRIX);
  const m = input && typeof input === "object" ? input : {};
  const rate = (v, label) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new IncentiveError(`Invalid percentage in the incentive matrix (${label}).`, 400, "MATRIX_INVALID");
    return q(n);
  };
  const money = (v, label) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 1e10) throw new IncentiveError(`Invalid amount in the incentive matrix (${label}).`, 400, "MATRIX_INVALID");
    return n;
  };
  for (const k of COMPONENTS) {
    const src = m.components && m.components[k];
    if (!src) continue;
    const label = COMPONENT_LABEL[k];
    // Older saved matrices listed only the paid tiers (with a weight each): the
    // final "everything else" tier is added with fee 0, weights are ignored.
    let tiers = (Array.isArray(src.tiers) ? src.tiers : []).map((t) => ({ limit: t && t.limit !== undefined ? t.limit : null, fee: t ? t.fee : 0 }));
    if (tiers.length && tiers[tiers.length - 1].limit !== null && tiers[tiers.length - 1].limit !== "") tiers.push({ limit: null, fee: 0 });
    if (tiers.length !== TIER_COUNT[k]) throw new IncentiveError(`Invalid percentage in the incentive matrix (${label}).`, 400, "MATRIX_INVALID");
    base.components[k].tiers = tiers.map((t, i) => ({
      limit: i === tiers.length - 1 ? null : rate(t.limit, `${label} tier ${i + 1}`),
      fee: money(t.fee, `${label} tier ${i + 1}`),
    }));
    const dir = base.components[k].direction;
    const limits = base.components[k].tiers.slice(0, -1).map((t) => t.limit);
    for (let i = 1; i < limits.length; i++) {
      if (dir === "higher" ? limits[i] > limits[i - 1] : limits[i] < limits[i - 1]) throw new IncentiveError(`Tier limits must be ordered from best to worst (${label}).`, 400, "MATRIX_ORDER");
    }
  }
  if (m.gateMinSla !== undefined) base.gateMinSla = rate(m.gateMinSla, "gate");
  const tierList = (list, label) => {
    if (!Array.isArray(list) || !list.length || list.length > 5) throw new IncentiveError(`Invalid amount in the incentive matrix (${label}).`, 400, "MATRIX_INVALID");
    const out = list.map((t, i) => ({ min: rate(t.min, `${label} ${i + 1}`), amount: money(t.amount, `${label} ${i + 1}`) }));
    for (let i = 1; i < out.length; i++) if (out[i].min > out[i - 1].min) throw new IncentiveError(`Tier limits must be ordered from best to worst (${label}).`, 400, "MATRIX_ORDER");
    return out;
  };
  if (m.slaScheme !== undefined) base.slaScheme = tierList(m.slaScheme, "SLA scheme");
  if (m.district !== undefined) base.district = tierList(m.district, "district");
  if (m.cod !== undefined) base.cod = { minRate: rate(m.cod.minRate, "COD"), amount: money(m.cod.amount, "COD") };
  if (m.notes !== undefined) base.notes = (Array.isArray(m.notes) ? m.notes : []).map((s) => String(s).trim().slice(0, 300)).filter(Boolean).slice(0, 5);
  return base;
}

/** BOBOT NILAI of tier index i (0-based): tier 1 = component bobot, later paid tiers halve it, fee 0 = 0. */
function tierWeight(key, component, i) {
  const t = component.tiers[i];
  if (!t || !t.fee) return 0;
  return q((COMPONENT_WEIGHT[key] || 0) / Math.pow(2, i));
}

/**
 * Tier of one component value: { tier (1-based), fee, weight }. The last tier
 * (no limit) takes every value the others do not; a missing value (no volume
 * in the KPI file) also falls into it. key (sla|cod|fd|backlog) gives the bobot.
 */
function tierOf(component, value, key = null) {
  const tiers = component.tiers;
  let idx = tiers.length - 1;
  if (isNum(value)) {
    const v = q(value);
    for (let i = 0; i < tiers.length - 1; i++) {
      const hit = component.direction === "higher" ? v >= tiers[i].limit : v <= tiers[i].limit;
      if (hit) { idx = i; break; }
    }
  }
  return { tier: idx + 1, fee: tiers[idx].fee, weight: key ? tierWeight(key, component, idx) : 0 };
}

/** First tier whose min is reached (list ordered best → worst), else 0. */
function amountByMin(list, value) {
  if (!isNum(value)) return 0;
  const v = q(value);
  for (const t of list) if (v >= t.min) return t.amount;
  return 0;
}

/**
 * KPI breakdown of one gerai (BREAKDOWN INSENTIF sheet).
 * metrics: { sla, cod, fd, backlog } (rates as in the KPI file)
 */
function kpiBreakdown(metrics, matrix = DEFAULT_MATRIX) {
  const gated = !(isNum(metrics.sla) && q(metrics.sla) >= matrix.gateMinSla);
  const out = { gated };
  let totalWeight = 0;
  let totalFee = 0;
  for (const k of COMPONENTS) {
    const t = tierOf(matrix.components[k], metrics[k], k);
    // Below the SLA gate only the SLA component can pay.
    const paid = k === "sla" || !gated;
    out[k] = { value: isNum(metrics[k]) ? metrics[k] : null, tier: t.tier, weight: paid ? t.weight : 0, fee: paid ? t.fee : 0 };
    totalWeight += out[k].weight;
    totalFee += out[k].fee;
  }
  out.totalWeight = q(totalWeight);
  out.totalFee = totalFee;
  return out;
}

/** INSENTIF sheet values of one gerai. */
function geraiIncentive(metrics, { scheme = "sla", hasAsscord = false } = {}, matrix = DEFAULT_MATRIX) {
  const kpi = kpiBreakdown(metrics, matrix);
  const coord = scheme === "kpi" ? kpi.totalFee : amountByMin(matrix.slaScheme, metrics.sla);
  const asscord = hasAsscord ? kpi.sla.fee : 0;
  const cod = !kpi.gated && isNum(metrics.cod) && q(metrics.cod) >= matrix.cod.minRate ? matrix.cod.amount : 0;
  return { kpi, coord, asscord, cod };
}

/** DISTRIC COORD amount of one gerai for a coordinator ({tier1_min, tier1_amount, tier2_min, tier2_amount}). */
function districtAmount(sla, coordinator, matrix = DEFAULT_MATRIX) {
  const list = coordinator && coordinator.tier1_amount !== undefined
    ? [{ min: q(coordinator.tier1_min), amount: Number(coordinator.tier1_amount) }, { min: q(coordinator.tier2_min), amount: Number(coordinator.tier2_amount) }]
    : matrix.district;
  return amountByMin(list, sla);
}

const average = (values) => {
  const nums = values.filter(isNum);
  return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
};
const sum = (values) => values.reduce((a, b) => a + (Number(b) || 0), 0);

/** 0.96 → "96.00%". */
function pct(v) {
  return `${(Math.round(v * 10000) / 100).toFixed(2)}%`;
}
/** Upper bound written in the template for "below this limit": 96% → 95.99%. */
const below = (v) => q(v - 0.0001);

/**
 * Condition texts of every tier, written exactly like the MATRICS sheet:
 *   higher-is-better  "≥ 96.00%" | "> 95.00%  -  ≤95.99%" | "< 95.99%"   (COD: "100.00%" | "≤ 99.99%")
 *   lower-is-better   "≤ 1.00%"  | "> 1.00%  -  ≤1.50%"   | "< 1.50%"
 */
function conditionTexts(component) {
  const t = component.tiers;
  const last = t.length - 1;
  return t.map((tier, i) => {
    if (component.direction === "higher") {
      if (i === 0) return tier.limit >= 1 ? pct(1) : `≥ ${pct(tier.limit)}`;
      if (i < last) return `> ${pct(tier.limit)}  -  ≤${pct(below(t[i - 1].limit))}`;
      return last === 1 ? `≤ ${pct(below(t[0].limit))}` : `< ${pct(below(t[last - 2].limit))}`;
    }
    if (i === 0) return `≤ ${pct(tier.limit)}`;
    if (i < last) return `> ${pct(t[i - 1].limit)}  -  ≤${pct(tier.limit)}`;
    return last === 1 ? `> ${pct(t[0].limit)}` : `< ${pct(t[last - 1].limit)}`;
  });
}

const MONTHS_ID = ["JANUARI", "FEBRUARI", "MARET", "APRIL", "MEI", "JUNI", "JULI", "AGUSTUS", "SEPTEMBER", "OKTOBER", "NOVEMBER", "DESEMBER"];

/**
 * Period label for the sheet titles ("OKTOBER 2026") from the PERIODE values:
 * a date ("2026-12-01" / Date / Excel serial) → month + year; a month name
 * ("OKTOBER") → that name + the given year.
 */
function periodLabel(periodValues, fallbackYear = new Date().getFullYear()) {
  for (const v of periodValues || []) {
    if (v instanceof Date && !Number.isNaN(v.getTime())) return `${MONTHS_ID[v.getUTCMonth()]} ${v.getUTCFullYear()}`;
    const s = String(v === null || v === undefined ? "" : v).trim();
    const m = s.match(/^(\d{4})-(\d{2})(?:-\d{2})?/);
    if (m) return `${MONTHS_ID[Number(m[2]) - 1] || ""} ${m[1]}`.trim();
    if (typeof v === "number" && v > 20000 && v < 80000) {
      const d = new Date(Math.round((v - 25569) * 86400 * 1000));
      return `${MONTHS_ID[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    }
    const up = s.toUpperCase();
    const month = MONTHS_ID.find((n) => up.startsWith(n));
    if (month) return /\d{4}/.test(up) ? up : `${month} ${fallbackYear}`;
  }
  return "";
}

module.exports = {
  COMPONENTS,
  COMPONENT_LABEL,
  COMPONENT_WEIGHT,
  TIER_COUNT,
  DEFAULT_MATRIX,
  MONTHS_ID,
  IncentiveError,
  normalizeMatrix,
  tierOf,
  tierWeight,
  amountByMin,
  kpiBreakdown,
  geraiIncentive,
  districtAmount,
  average,
  sum,
  conditionTexts,
  periodLabel,
  pct,
};
