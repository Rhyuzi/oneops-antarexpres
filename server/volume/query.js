"use strict";

/**
 * Volume analyzer — query normalization + SQL builders (pure, unit-tested in
 * tests/test-volume.js). Every column / expression in the SQL comes from the
 * fixed lists in rules.js or from a VALIDATED tier list (numbers only, inlined
 * as numeric literals); user input otherwise only travels as a bound parameter.
 * Column aliases are generated (m0, m1, g0 …), never user text.
 *
 * Query input (GET params or the export / chart body):
 *   periodFrom, periodTo   YYYY-MM (at most 36 months)
 *   wilayahId              one wilayah (a leader hub is forced to its own)
 *   groupBy                "period,tujuan_kota" — up to 4 of DIMENSIONS + period, wilayah, berat
 *   metrics                "tiers,grand_total,…" — "tiers" = every tier + invalid + unmatched;
 *                          single tier metrics are "tier:<id>"; unknown tier keys (a tier
 *                          removed since a preset was saved) are dropped, not refused
 *   filters                { dim: [values] } or "f.<dim>=v1|v2" params (≤ 50 values each)
 *   sort, dir, page, pageSize (≤ 200)
 */

const {
  DIMENSIONS, DIMENSION_KEYS, VIRTUAL_DIMENSIONS, STATIC_METRICS, STATIC_METRIC_KEYS,
  INVALID_TIER, UNMATCHED_TIER, tierKey, isTierKey, isPeriod,
} = require("./rules");

const MAX_GROUP_BY = 4;
const MAX_MONTHS = 36;
const MAX_PAGE_SIZE = 200;
const MAX_FILTER_VALUES = 50;

class VolumeError extends Error {
  constructor(message, code, status = 400, details) {
    super(message);
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

const GROUP_SQL = Object.freeze({
  period: "s.period",
  wilayah: "w.name",
  berat: "a.berat",
  ...Object.fromEntries(DIMENSION_KEYS.map((k) => [k, `a.${k}`])),
});
const ALL_GROUP_KEYS = [...VIRTUAL_DIMENSIONS, ...DIMENSION_KEYS];
const FILTER_KEYS = DIMENSION_KEYS;

const list = (v) => {
  if (Array.isArray(v)) return v.map(String);
  if (v === undefined || v === null || v === "") return [];
  return String(v).split(",").map((s) => s.trim()).filter(Boolean);
};

function monthsBetween(a, b) {
  const [ya, ma] = a.split("-").map(Number);
  const [yb, mb] = b.split("-").map(Number);
  return (yb - ya) * 12 + (mb - ma) + 1;
}

/** Numeric literal of a validated tier bound (never user text). */
function lit(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) throw new Error("invalid tier bound");
  return String(Math.round(x * 100) / 100);
}
const condOf = (t) => (t.max === null ? `a.berat >= ${lit(t.min)}` : t.min === t.max ? `a.berat = ${lit(t.min)}` : `a.berat BETWEEN ${lit(t.min)} AND ${lit(t.max)}`);

/** Every selectable metric for a tier list: tiers (in order) + invalid + unmatched + fixed metrics. */
function metricCatalog(tiers) {
  const t = (tiers || []).map((x) => ({
    key: tierKey(x),
    sql: `SUM(CASE WHEN ${condOf(x)} THEN a.rows_total ELSE 0 END)`,
    kind: "int",
    tier: { id: x.id, label: x.label, min: x.min, max: x.max },
  }));
  const any = (tiers || []).map(condOf);
  return [
    ...t,
    { key: INVALID_TIER, sql: "SUM(CASE WHEN a.berat IS NULL THEN a.rows_total ELSE 0 END)", kind: "int", bucket: true },
    {
      key: UNMATCHED_TIER,
      sql: any.length ? `SUM(CASE WHEN a.berat IS NOT NULL AND NOT (${any.join(" OR ")}) THEN a.rows_total ELSE 0 END)` : "SUM(CASE WHEN a.berat IS NOT NULL THEN a.rows_total ELSE 0 END)",
      kind: "int",
      bucket: true,
    },
    ...STATIC_METRICS,
  ];
}
/** Keys "tiers" expands to. */
const tierBucketKeys = (tiers) => [...(tiers || []).map(tierKey), INVALID_TIER, UNMATCHED_TIER];
const defaultMetrics = (tiers) => [...tierBucketKeys(tiers), "grand_total"];

/** Filters from { dim: [..] } and/or flat "f.dim" params ("v1|v2"). */
function readFilters(input) {
  const out = {};
  const add = (dim, values) => {
    if (!FILTER_KEYS.includes(dim)) throw new VolumeError(`Unknown filter field: ${dim}.`, "VOLUME_FIELD_UNKNOWN");
    const vals = [...new Set((Array.isArray(values) ? values : String(values).split("|")).map((v) => String(v).slice(0, 100)))];
    if (vals.length > MAX_FILTER_VALUES) throw new VolumeError(`At most ${MAX_FILTER_VALUES} values per filter.`, "VOLUME_FILTER_TOO_MANY");
    if (vals.length) out[dim] = vals;
  };
  const f = input.filters;
  if (f && typeof f === "object" && !Array.isArray(f)) for (const [k, v] of Object.entries(f)) add(k, v);
  else if (typeof f === "string" && f.trim()) {
    let parsed;
    try {
      parsed = JSON.parse(f);
    } catch (_) {
      throw new VolumeError("Invalid filter.", "VOLUME_FILTER_INVALID");
    }
    if (parsed && typeof parsed === "object") for (const [k, v] of Object.entries(parsed)) add(k, v);
  }
  for (const [k, v] of Object.entries(input)) if (k.startsWith("f.")) add(k.slice(2), v);
  return out;
}

/**
 * Validated query for a tier list. scope: scanScope view — "scoped" forces
 * its wilayah, "missing" is refused (403). opts.periodOptional: presets.
 */
function normalizeQuery(input = {}, scope = { mode: "all" }, tiers = [], opts = {}) {
  if (scope.mode === "missing") {
    throw new VolumeError("Your account has no wilayah set. Ask an admin to set it in Account Management.", "SCOPE_MISSING", 403);
  }
  let periodFrom = String(input.periodFrom || "");
  let periodTo = String(input.periodTo || periodFrom);
  if (opts.periodOptional && !periodFrom) periodFrom = periodTo = "2000-01";
  if (!isPeriod(periodFrom) || !isPeriod(periodTo)) throw new VolumeError("Choose the months (YYYY-MM).", "VOLUME_PERIOD_INVALID");
  if (periodFrom > periodTo) throw new VolumeError("The first month is after the last month.", "VOLUME_PERIOD_ORDER");
  if (monthsBetween(periodFrom, periodTo) > MAX_MONTHS) throw new VolumeError(`At most ${MAX_MONTHS} months at once.`, "VOLUME_PERIOD_RANGE");

  let wilayahId = input.wilayahId === undefined || input.wilayahId === null || input.wilayahId === "" ? null : Number(input.wilayahId);
  if (wilayahId !== null && !(Number.isInteger(wilayahId) && wilayahId > 0)) throw new VolumeError("Unknown wilayah.", "VOLUME_WILAYAH_INVALID");
  if (scope.mode === "scoped") {
    if (wilayahId !== null && wilayahId !== scope.wilayahId) {
      throw new VolumeError("Your account can only see its own wilayah.", "SCOPE_WILAYAH", 403);
    }
    wilayahId = scope.wilayahId;
  }

  const groupBy = orderGroupBy([...new Set(list(input.groupBy))]);
  for (const g of groupBy) if (!ALL_GROUP_KEYS.includes(g)) throw new VolumeError(`Unknown field: ${g}.`, "VOLUME_FIELD_UNKNOWN");
  if (groupBy.length > MAX_GROUP_BY) throw new VolumeError(`At most ${MAX_GROUP_BY} fields at once.`, "VOLUME_GROUP_TOO_MANY");

  const catalog = metricCatalog(tiers);
  const known = new Set(catalog.map((m) => m.key));
  let wanted = [];
  for (const m of list(input.metrics)) {
    if (m === "tiers") wanted.push(...tierBucketKeys(tiers));
    else if (known.has(m)) wanted.push(m);
    else if (isTierKey(m)) continue; // a tier that no longer exists (older preset) — dropped
    else throw new VolumeError(`Unknown metric: ${m}.`, "VOLUME_METRIC_UNKNOWN");
  }
  if (!wanted.length) wanted = defaultMetrics(tiers);
  const metrics = catalog.map((m) => m.key).filter((k) => wanted.includes(k)); // stable order

  const filters = readFilters(input);

  const sortable = [...groupBy, ...metrics];
  let sort = String(input.sort || "");
  if (!sortable.includes(sort)) sort = groupBy.includes("period") ? "period" : groupBy.includes("berat") ? "berat" : metrics.includes("grand_total") ? "grand_total" : groupBy[0] || metrics[0];
  let dir = String(input.dir || "").toLowerCase();
  if (dir !== "asc" && dir !== "desc") dir = groupBy.includes(sort) ? "asc" : "desc";

  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(input.pageSize, 10) || 50));
  const page = Math.max(1, Number.parseInt(input.page, 10) || 1);
  return { periodFrom, periodTo, wilayahId, groupBy, metrics, filters, sort, dir, page, pageSize };
}

/**
 * Wilayah + Periode together → hierarchy: Wilayah is group 1, Periode group 2,
 * then the other fields in the chosen order. Any other selection keeps its order.
 */
function orderGroupBy(list) {
  if (!(list.includes("wilayah") && list.includes("period"))) return list;
  return ["wilayah", "period", ...list.filter((g) => g !== "wilayah" && g !== "period")];
}
/**
 * Two or more fields → group tree (server/volume/tree.js): field 1 = top group
 * row, the next ones nested, the last one the rows; subtotals per group.
 */
const treeGrouped = (q) => Boolean(q && q.groupBy && q.groupBy.length >= 2);

/** WHERE clause + params shared by every query. */
function whereOf(q) {
  const parts = ["s.period BETWEEN ? AND ?"];
  const params = [q.periodFrom, q.periodTo];
  if (q.wilayahId) {
    parts.push("s.wilayah_id = ?");
    params.push(q.wilayahId);
  }
  for (const [dim, vals] of Object.entries(q.filters || {})) {
    parts.push(`${GROUP_SQL[dim]} IN (${vals.map(() => "?").join(", ")})`);
    params.push(...vals);
  }
  return { where: parts.join(" AND "), params };
}

const FROM = "FROM volume_aggregates a JOIN volume_snapshots s ON s.id = a.snapshot_id JOIN master_wilayah w ON w.id = s.wilayah_id";

const groupSql = (g, tree) => (tree && g === "berat" ? "IFNULL(a.berat, -1)" : GROUP_SQL[g]);

/** SELECT parts + alias maps for a query. tree: Berat NULL as -1 (a rollup subtotal is the only NULL). */
function selectParts(q, tiers, tree = false) {
  const catalog = metricCatalog(tiers);
  const metricDefs = catalog.filter((m) => q.metrics.includes(m.key));
  const alias = {};
  q.groupBy.forEach((g, i) => (alias[g] = `g${i}`));
  metricDefs.forEach((m, i) => (alias[m.key] = `m${i}`));
  return {
    alias,
    groupCols: q.groupBy.map((g) => `${groupSql(g, tree)} AS ${alias[g]}`),
    groupExpr: q.groupBy.map((g) => groupSql(g, tree)),
    metricCols: metricDefs.map((m) => `${m.sql} AS ${alias[m.key]}`),
  };
}

/**
 * @returns {{ rows, count, totals, alias, tree }} — rows: one page; limit = false →
 *   every group (export / chart, capped by maxRows).
 *
 * Two or more fields (tree, unless flat): GROUP BY … WITH ROLLUP in a subquery
 * (MariaDB / MySQL both allow ORDER BY + LIMIT outside it). A row whose field k
 * is NULL is the subtotal of the fields before k; the grand total (field 1
 * NULL) is left out (the totals query has it). Order: each parent field (ASC,
 * or the chosen direction when sorted by it), its subtotal row first, then the
 * sort column inside the innermost group, then the last field.
 */
function buildSummarySql(q, tiers, { limit = true, maxRows = null, flat = false } = {}) {
  const { where, params } = whereOf(q);
  const tree = !flat && treeGrouped(q);
  const { alias, groupCols, groupExpr, metricCols } = selectParts(q, tiers, tree);
  const select = [...groupCols, ...metricCols].join(", ");
  const group = groupExpr.length ? ` GROUP BY ${groupExpr.join(", ")}` : "";
  const dirSql = q.dir === "asc" ? "ASC" : "DESC";
  let tail = "";
  const rowParams = [...params];
  if (limit && groupExpr.length) {
    tail = " LIMIT ? OFFSET ?";
    rowParams.push(q.pageSize, (q.page - 1) * q.pageSize);
  } else if (maxRows && groupExpr.length) {
    tail = " LIMIT ?";
    rowParams.push(maxRows + 1); // one more = "too many" signal
  }
  const totals = { sql: `SELECT ${metricCols.join(", ")} ${FROM} WHERE ${where}`, params: [...params] };
  if (tree) {
    const n = q.groupBy.length;
    const dirOf = (k) => (q.sort === q.groupBy[k] ? dirSql : "ASC");
    const order = [];
    for (let k = 0; k < n - 1; k++) order.push(`r.g${k} ${dirOf(k)}`, `(r.g${k + 1} IS NULL) DESC`);
    if (!q.groupBy.includes(q.sort)) order.push(`r.${alias[q.sort]} ${dirSql}`);
    order.push(`r.g${n - 1} ${dirOf(n - 1)}`);
    const inner = `SELECT ${select} ${FROM} WHERE ${where}${group} WITH ROLLUP`;
    return {
      alias,
      tree,
      rows: { sql: `SELECT r.* FROM (${inner}) r WHERE r.g0 IS NOT NULL ORDER BY ${order.join(", ")}${tail}`, params: rowParams },
      count: { sql: `SELECT COUNT(*) AS n FROM (${inner}) r WHERE r.g0 IS NOT NULL`, params: [...params] },
      totals,
    };
  }
  const order = groupExpr.length ? ` ORDER BY ${alias[q.sort]} ${dirSql}${q.groupBy.map((g) => `, ${alias[g]} ASC`).join("")}` : "";
  return {
    alias,
    tree,
    rows: { sql: `SELECT ${select} ${FROM} WHERE ${where}${group}${order}${tail}`, params: rowParams },
    count: groupExpr.length ? { sql: `SELECT COUNT(*) AS n FROM (SELECT 1 ${FROM} WHERE ${where}${group}) x`, params: [...params] } : null,
    totals,
  };
}

/** Distinct values of one dimension (filter picker), most rows first. */
function buildValuesSql(q, dim, search, limitN = 50) {
  if (!DIMENSION_KEYS.includes(dim)) throw new VolumeError(`Unknown field: ${dim}.`, "VOLUME_FIELD_UNKNOWN");
  const others = { ...q.filters };
  delete others[dim]; // the picker lists every value of its own field
  const { where, params } = whereOf({ ...q, filters: others });
  const p = [...params];
  let extra = "";
  if (search) {
    extra = ` AND a.${dim} LIKE ?`;
    p.push(`%${String(search).replace(/[\\%_]/g, (c) => `\\${c}`).slice(0, 100)}%`);
  }
  p.push(Math.min(200, Math.max(1, limitN)));
  return {
    sql: `SELECT a.${dim} AS value, SUM(a.rows_total) AS n ${FROM} WHERE ${where}${extra} GROUP BY a.${dim} ORDER BY n DESC, value ASC LIMIT ?`,
    params: p,
  };
}

/**
 * DB row (aliases) → { field: value, metric: number }. tree: rollup rows get
 * `_level` = number of leading fields set (N = a normal row); Berat -1 = invalid.
 */
function numericRow(row, q, alias, tree = false) {
  const out = {};
  let level = 0;
  let open = true;
  for (const g of q.groupBy) {
    const v = row[alias[g]];
    const isNull = v === null || v === undefined;
    if (open && !isNull) level++;
    else open = false;
    out[g] = isNull || (g === "berat" && Number(v) < 0) ? "" : g === "berat" ? String(Number(v)) : String(v);
  }
  if (tree) out._level = level;
  for (const m of q.metrics) {
    const v = row[alias[m]];
    out[m] = v === null || v === undefined ? null : Number(v);
  }
  return out;
}

module.exports = {
  VolumeError,
  GROUP_SQL,
  ALL_GROUP_KEYS,
  FILTER_KEYS,
  MAX_GROUP_BY,
  MAX_MONTHS,
  MAX_PAGE_SIZE,
  metricCatalog,
  tierBucketKeys,
  defaultMetrics,
  normalizeQuery,
  orderGroupBy,
  treeGrouped,
  buildSummarySql,
  buildValuesSql,
  numericRow,
  DIMENSIONS,
  STATIC_METRIC_KEYS,
};
