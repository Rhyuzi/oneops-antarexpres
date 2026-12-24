"use strict";

/**
 * Volume analyzer — the ONE pivot layout (group tree) used by the page
 * (/api/volume/summary → entries) and by every export (.xlsx / .csv / .pdf).
 *
 * Two or more "Kelompokkan per" fields (any combination, at most 4) make a
 * tree: field 1 is the top group row, fields 2 … N-1 nested group rows below
 * it, field N the rows themselves. A group value is shown once, on its group
 * row (never repeated on the rows below), and the group row carries the
 * subtotals of its block. The subtotals come from the database (GROUP BY …
 * WITH ROLLUP — rows with `_level` < N), so non-additive metrics such as the
 * average weight are exact too. One field (or none) = flat rows.
 *
 * Entries:
 *   { type: "group", level, dim, value, values, continued }
 *       level 0 = top group; values = subtotals ({ metric: number }), or null
 *       on a "continued" group row that repeats a parent at the top of a page
 *       whose own group row (with the subtotals) is on an earlier page
 *   { type: "row", level, row }   level = N - 1 (indent), row = fields + metrics
 */

/** Tree layout? (two or more fields). */
const isTree = (q) => Boolean(q && Array.isArray(q.groupBy) && q.groupBy.length >= 2);

/** Depth of a row: `_level` (rollup subtotal rows) or the number of fields (a normal row). */
const levelOf = (q, row) => (row && Number.isInteger(row._level) ? row._level : q.groupBy.length);

/** A row without the internal `_level` marker. */
function cleanRow(row) {
  if (!row || row._level === undefined) return row;
  const out = { ...row };
  delete out._level;
  return out;
}

/** The normal rows only (rollup subtotal rows left out). */
const leafRows = (q, rows) => (rows || []).filter((r) => levelOf(q, r) === q.groupBy.length).map(cleanRow);

/** Rows (normal + rollup subtotal rows, in SQL order) → display entries. */
function pivotEntries(q, rows) {
  const N = q.groupBy.length;
  if (N < 2) return leafRows(q, rows).map((row) => ({ type: "row", level: 0, row }));
  const out = [];
  const open = []; // open[k] = path key of the group row last shown at level k
  const keyAt = (row, k) => JSON.stringify(q.groupBy.slice(0, k + 1).map((g) => row[g]));
  const metricsOf = (row) => Object.fromEntries(q.metrics.map((m) => [m, row[m] === undefined ? null : row[m]]));
  const group = (row, k, values) => {
    out.push({ type: "group", level: k, dim: q.groupBy[k], value: row[q.groupBy[k]] === undefined ? "" : row[q.groupBy[k]], values, continued: values === null });
    open[k] = keyAt(row, k);
    open.length = k + 1;
  };
  for (const row of rows || []) {
    const lvl = levelOf(q, row);
    if (lvl < 1) continue; // grand total (the totals line shows it)
    const own = lvl < N ? lvl - 1 : -1; // level of the group row this rollup row is
    const lastParent = lvl < N ? lvl - 2 : N - 2;
    // A block that started on an earlier page: repeat its parents (without subtotals).
    for (let k = 0; k <= lastParent; k++) if (open[k] !== keyAt(row, k)) group(row, k, null);
    if (own >= 0) group(row, own, metricsOf(row));
    else out.push({ type: "row", level: N - 1, row: cleanRow(row) });
  }
  return out;
}

module.exports = { isTree, levelOf, leafRows, pivotEntries };
