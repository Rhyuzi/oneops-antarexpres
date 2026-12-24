"use strict";

/**
 * Volume analyzer — chart data rules (pure, unit-tested in tests/test-volume.js;
 * mirrored by chartPlan in src/lib/volume.ts, which picks the charts drawn).
 *
 * The APPLIED selection is the single source of truth: the chart data carries
 * every tier bucket + Jumlah resi + the other chosen measures (Total berat,
 * Rata-rata berat, Total berat volume, Total biaya — never Berat Asli), for
 * the same months, wilayah and filters as the pivot.
 *
 * All wilayah + Periode in "Kelompokkan per" → per-wilayah charts as well: the
 * data is read ONCE grouped by (wilayah, period); the collective months are
 * summed from it (the average weight recomputed from its parts), so the extra
 * charts cost no extra scan of the aggregates.
 */

const { STATIC_METRIC_KEYS, INVALID_TIER } = require("./rules");
const { tierBucketKeys } = require("./query");

/** Per-wilayah charts? (every wilayah in scope + Periode chosen). */
const perWilayahCharts = (q) => Boolean(q && !q.wilayahId && Array.isArray(q.groupBy) && q.groupBy.includes("period"));

/** Metrics of the chart data: every tier bucket, Jumlah resi, then the other chosen measures. */
function chartMetricsOf(q, tiers) {
  const extra = STATIC_METRIC_KEYS.filter((k) => k !== "grand_total" && (q.metrics || []).includes(k));
  return [...tierBucketKeys(tiers), "grand_total", ...extra];
}

/** Metrics to READ for the per-wilayah rows: + Total berat when the average is wanted (to recompute it per month). */
const readMetricsOf = (metrics) => (metrics.includes("avg_berat") && !metrics.includes("sum_berat") ? [...metrics, "sum_berat"] : metrics);

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * (wilayah, period) rows → one row per period (ascending): additive metrics
 * summed, Rata-rata berat = Σ berat / resi with a valid weight (as the SQL).
 */
function sumByPeriod(rows, metrics) {
  const by = new Map();
  for (const r of rows || []) {
    const p = String(r.period);
    if (!by.has(p)) by.set(p, { period: p, _sumBerat: 0 });
    const acc = by.get(p);
    for (const m of metrics) if (m !== "avg_berat") acc[m] = (acc[m] || 0) + (Number(r[m]) || 0);
    acc._sumBerat += Number(r.sum_berat) || 0;
  }
  return [...by.values()]
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0))
    .map((acc) => {
      const out = { period: acc.period };
      for (const m of metrics) {
        if (m === "avg_berat") {
          const valid = (acc.grand_total || 0) - (acc[INVALID_TIER] || 0);
          out[m] = valid > 0 ? round2(acc._sumBerat / valid) : null;
        } else out[m] = Number.isInteger(acc[m]) ? acc[m] : round2(acc[m] || 0);
      }
      return out;
    });
}

/** "Other" (beyond the top categories) = totals − top; not for the average (not additive). */
function otherOf(top, totals, metrics) {
  const other = {};
  let any = false;
  for (const m of metrics) {
    if (m === "avg_berat") {
      other[m] = null;
      continue;
    }
    const sum = top.reduce((s, r) => s + (Number(r[m]) || 0), 0);
    other[m] = round2((Number(totals[m]) || 0) - sum);
    if (other[m]) any = true;
  }
  return any ? other : null;
}

module.exports = { perWilayahCharts, chartMetricsOf, readMetricsOf, sumByPeriod, otherOf };
