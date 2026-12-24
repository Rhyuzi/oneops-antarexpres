/**
 * Volume analyzer charts — pure SVG builders (unit-tested in
 * tests/test-volume.js). The same SVG is shown on the page and rasterized
 * (PNG for .xlsx, JPEG for .pdf) for the export, so the file shows exactly
 * what the user saw. Input is the aggregated chart data of /api/volume/chart
 * — never raw rows.
 *
 * Colour: tiers are ORDINAL (1-2 < 3 < 8+), so they take one hue light→dark
 * (blue ramp, validated ordinal: monotone lightness, visible step gaps, light
 * end ≥ 2:1 on white). The ramp has 5 distinguishable steps: with more than
 * 5 tiers the 5th series is "≥ <min of tier 5> KG" (the rest folded) — the
 * table keeps every tier. Invalid / outside-the-tiers are neutral greys.
 * Every series is named in a legend; each mark has a hover text (data-tip).
 *
 *   line  small multiples: one panel per series, each with its own y scale
 *         (the tiers differ by orders of magnitude; one shared axis would
 *         flatten every small tier)
 *   bar   vertical bars, one colour per bar: per category (biggest first) when a
 *         field is grouped, else one bar per tier; dashed grid, Y values in pills
 *   pie   donut of the tier share of the Grand Total
 *   stack stacked bars per month (per-wilayah tier chart): one segment per
 *         tier series, legend above, 2 px surface gap between segments
 * A single measure (Jumlah resi, Total berat, Rata-rata berat, …) is one
 * series (measureSeries): one line panel, or bars in one colour per month.
 */
import type { Tier } from './volume'

export const TIER_RAMP = ['#84b9f3', '#519ced', '#257de0', '#1b64be', '#0f4a96'] as const
export const INVALID_COLOR = '#a3a3a3'
export const UNMATCHED_COLOR = '#5c5c5c'
const SURFACE = '#ffffff'
const TEXT = '#1e293b'
const TEXT_2 = '#64748b'
const GRID = '#e2e8f0'
const FONT = "Inter, 'Segoe UI', Arial, sans-serif"

export interface ChartSeries { key: string; label: string; color: string; keys: string[] }
export type Row = Record<string, string | number | null>
export interface ChartLabels { invalid: string; unmatched: string; folded: (min: string) => string; other: string; empty: string; total: string }

const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0)

/** Ramp steps for n ordinal series, spread over the 5 validated steps. */
export function rampFor(n: number): string[] {
  if (n <= 0) return []
  if (n === 1) return [TIER_RAMP[2]]
  return Array.from({ length: n }, (_, i) => TIER_RAMP[Math.round((i * (TIER_RAMP.length - 1)) / (n - 1))])
}

/**
 * Chart series for a tier list: ≤ 5 tier series (the rest folded into the 5th),
 * then invalid and outside-the-tiers — each only when it has a value in `totals`.
 */
export function chartSeries(tiers: Tier[], totals: Row, L: ChartLabels): ChartSeries[] {
  const keyOf = (t: Tier): string => `tier:${t.id}`
  let groups: Array<{ label: string; keys: string[] }>
  if (tiers.length <= TIER_RAMP.length) groups = tiers.map((t) => ({ label: t.label, keys: [keyOf(t)] }))
  else {
    const head = tiers.slice(0, TIER_RAMP.length - 1)
    const rest = tiers.slice(TIER_RAMP.length - 1)
    groups = [...head.map((t) => ({ label: t.label, keys: [keyOf(t)] })), { label: L.folded(String(rest[0].min).replace(/\.0+$/, '')), keys: rest.map(keyOf) }]
  }
  const colors = rampFor(groups.length)
  const out: ChartSeries[] = groups.map((g, i) => ({ key: g.keys.length > 1 ? 'tier:rest' : g.keys[0], label: g.label, color: colors[i], keys: g.keys }))
  if (num(totals.t_invalid)) out.push({ key: 't_invalid', label: L.invalid, color: INVALID_COLOR, keys: ['t_invalid'] })
  if (num(totals.t_unmatched)) out.push({ key: 't_unmatched', label: L.unmatched, color: UNMATCHED_COLOR, keys: ['t_unmatched'] })
  return out
}

/** Value of a series in a row (folded series = sum of its tiers). */
export const seriesValue = (row: Row, s: ChartSeries): number => s.keys.reduce((a, k) => a + num(row[k]), 0)

/** Rounded "nice" axis maximum and tick step. */
export function niceScale(max: number, ticks = 4): { max: number; step: number } {
  if (!(max > 0)) return { max: 1, step: 1 }
  const raw = max / ticks
  const pow = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) as number
  return { max: Math.ceil(max / step) * step, step }
}


const frame = (w: number, h: number, body: string, title: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" font-family="${FONT}" role="img" aria-label="${esc(title)}"><rect width="${w}" height="${h}" fill="${SURFACE}"/>${body}</svg>`

/**
 * Small-multiples line chart: one panel per series over the periods.
 * fmt formats a count for labels / tooltips.
 */
export function lineChartSvg(opts: {
  title: string
  periods: string[]
  /** Axis text per period (e.g. "Nov 2026"); defaults to the period. */
  periodLabels?: string[]
  /** Tooltip text per period (e.g. "November 2026 (2026-11)"); defaults to the period. */
  periodTips?: string[]
  rows: Row[]
  series: ChartSeries[]
  fmt: (n: number) => string
  width?: number
  /** Sum of the panel in its corner (off for an average: a sum of averages means nothing). */
  showTotal?: boolean
  /** Thin dashed reference line at the mean of each panel, labelled (e.g. "rata-rata"). */
  anchorLabel?: string
}): string {
  const W = opts.width || 960
  const cols = opts.series.length <= 2 ? opts.series.length || 1 : opts.series.length <= 4 ? 2 : 3
  const rowsN = Math.ceil(opts.series.length / cols) || 1
  const panelW = (W - 32 - (cols - 1) * 24) / cols
  const panelH = 170
  const H = 16 + rowsN * (panelH + 24)
  const parts: string[] = []
  const n = opts.periods.length
  opts.series.forEach((s, i) => {
    const px = 16 + (i % cols) * (panelW + 24)
    const py = 16 + Math.floor(i / cols) * (panelH + 24)
    const values = opts.rows.map((r) => seriesValue(r, s))
    const { max, step } = niceScale(Math.max(...values, 0), 3)
    const left = px + 52
    const right = px + panelW - 12
    const top = py + 34
    const bottom = py + panelH - 22
    const xAt = (j: number): number => (n <= 1 ? (left + right) / 2 : left + ((right - left) * j) / (n - 1))
    const yAt = (v: number): number => bottom - ((bottom - top) * v) / max
    const total = values.reduce((a, b) => a + b, 0)
    parts.push(`<text x="${px}" y="${py + 14}" font-size="13" font-weight="700" fill="${TEXT}">${esc(s.label)}</text>`)
    if (opts.showTotal !== false) parts.push(`<text x="${px + panelW - 4}" y="${py + 14}" font-size="12" text-anchor="end" fill="${TEXT_2}">${esc(opts.fmt(total))}</text>`)
    for (let v = 0; v <= max + 1e-9; v += step) {
      const y = yAt(v)
      parts.push(`<line x1="${left}" x2="${right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${GRID}" stroke-width="1" stroke-dasharray="5 4"/>`)
      parts.push(`<text x="${left - 6}" y="${(y + 4).toFixed(1)}" font-size="10" text-anchor="end" fill="${TEXT_2}">${esc(opts.fmt(v))}</text>`)
    }
    const labelEvery = Math.max(1, Math.ceil(n / 6))
    opts.periods.forEach((p, j) => {
      if (j % labelEvery === 0 || j === n - 1) parts.push(`<text x="${xAt(j).toFixed(1)}" y="${bottom + 15}" font-size="10" text-anchor="middle" fill="${TEXT_2}">${esc(opts.periodLabels?.[j] || p)}</text>`)
    })
    if (opts.anchorLabel && n > 1) {
      // Anchor: the mean of the months, thin and dashed, under the series line.
      const mean = total / n
      const ya = yAt(mean).toFixed(1)
      parts.push(`<line x1="${left}" x2="${right}" y1="${ya}" y2="${ya}" stroke="${TEXT_2}" stroke-width="1" stroke-dasharray="2 3" data-anchor="mean"/>`)
      parts.push(`<text x="${right}" y="${(Number(ya) - 4).toFixed(1)}" font-size="10" text-anchor="end" fill="${TEXT_2}">${esc(`${opts.anchorLabel} ${opts.fmt(Math.round(mean * 100) / 100)}`)}</text>`)
    }
    if (n > 1) parts.push(`<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" points="${values.map((v, j) => `${xAt(j).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ')}"/>`)
    values.forEach((v, j) => {
      parts.push(`<circle cx="${xAt(j).toFixed(1)}" cy="${yAt(v).toFixed(1)}" r="4" fill="${s.color}" stroke="${SURFACE}" stroke-width="2" data-tip="${esc(`${s.label} · ${opts.periodTips?.[j] || opts.periods[j]}: ${opts.fmt(v)}`)}"/>`)
    })
  })
  return frame(W, H, parts.join(''), opts.title)
}

/**
 * Bar colours: one per bar, a blue family (biru tua, cyan, indigo, soft blue,
 * teal). Validated as an adjacent-pair categorical set (CVD ΔE ≥ 11, normal
 * vision ≥ 15, wrap-around included). Two steps sit under 3:1 on white, so
 * every bar is also named on the X axis and carries its value on top — colour
 * is never the only identity. "Other" bars are neutral grey.
 */
export const BAR_COLORS = ['#2a5db0', '#3ab4d4', '#5b5fd0', '#7d9ff0', '#10a0a0'] as const
export const OTHER_COLOR = INVALID_COLOR
const PILL = '#1b64be'
const PILL_TEXT = '#ffffff'

export interface Bar { label: string; value: number; color: string; tip: string }

/** Tooltip text for one bar: the name, its total, then its non-zero tier parts. */
function barTip(name: string, row: Row, series: ChartSeries[], total: number, fmt: (n: number) => string, totalLabel: string): string {
  const lines = [name, `${totalLabel}: ${fmt(total)}`]
  for (const s of series) {
    const v = seriesValue(row, s)
    if (v) lines.push(`${s.label}: ${fmt(v)}`)
  }
  return lines.join('\n')
}

/**
 * One bar per category (value = resi of every series), colours in order;
 * `otherLast` marks the last category as the folded "Other" (grey).
 */
export function categoryBars(opts: { names: string[]; rows: Row[]; series: ChartSeries[]; otherLast: boolean; fmt: (n: number) => string; totalLabel: string }): Bar[] {
  let c = 0
  return opts.names.map((name, i) => {
    const row = opts.rows[i] || {}
    const value = opts.series.reduce((a, s) => a + seriesValue(row, s), 0)
    const isOther = opts.otherLast && i === opts.names.length - 1
    const color = isOther ? OTHER_COLOR : BAR_COLORS[c++ % BAR_COLORS.length]
    return { label: name, value, color, tip: barTip(name, row, opts.series, value, opts.fmt, opts.totalLabel) }
  })
}

/** One bar per tier series (the tier colours), from the totals. */
export function tierBars(opts: { totals: Row; series: ChartSeries[]; fmt: (n: number) => string; pct: (n: number) => string }): Bar[] {
  const values = opts.series.map((s) => seriesValue(opts.totals, s))
  const total = values.reduce((a, b) => a + b, 0)
  return opts.series.map((s, i) => ({ label: s.label, value: values[i], color: s.color, tip: `${s.label}\n${opts.fmt(values[i])}${total ? ` (${opts.pct((100 * values[i]) / total)})` : ''}` }))
}

/** One measure as a chart series (one colour). */
export const measureSeries = (key: string, label: string): ChartSeries => ({ key, label, color: BAR_COLORS[0], keys: [key] })

/** One bar per month of a single measure — one colour (same entity), name = the month. */
export function periodBars(opts: { labels: string[]; tips: string[]; rows: Row[]; series: ChartSeries; fmt: (n: number) => string }): Bar[] {
  return opts.rows.map((r, i) => {
    const value = seriesValue(r, opts.series)
    return { label: opts.labels[i], value, color: opts.series.color, tip: `${opts.tips[i]}\n${opts.series.label}: ${opts.fmt(value)}` }
  })
}

/** Up to two lines of at most `max` characters (word wrap, then "…"). */
export function wrapLabel(text: string, max: number): string[] {
  const words = String(text).split(/\s+/).filter(Boolean)
  const lines: string[] = []
  let cur = ''
  for (const w0 of words) {
    let w = w0
    while (w.length > max) {
      if (cur) {
        lines.push(cur)
        cur = ''
      }
      lines.push(w.slice(0, max))
      w = w.slice(max)
    }
    if (!cur) cur = w
    else if (cur.length + 1 + w.length <= max) cur += ` ${w}`
    else {
      lines.push(cur)
      cur = w
    }
  }
  if (cur) lines.push(cur)
  if (lines.length <= 2) return lines
  const second = lines[1]
  return [lines[0], `${second.length >= max ? second.slice(0, max - 1) : second}…`]
}

/** Attribute-safe multi-line text (newline as a character reference). */
const escTip = (s: string): string => esc(s).replace(/\n/g, '&#10;')

/**
 * Vertical bars: dashed horizontal grid, Y values in pill badges, one colour
 * per bar, 4px rounded tops anchored at the baseline, value on top of every
 * bar and the name (≤ 2 lines) under it. Every bar has a hover text.
 */
export function barChartSvg(opts: { title: string; bars: Bar[]; fmt: (n: number) => string; width?: number }): string {
  const W = opts.width || 960
  const n = opts.bars.length || 1
  const { max, step } = niceScale(Math.max(...opts.bars.map((b) => b.value), 0), 5)
  const ticks: number[] = []
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v)
  const pillW = Math.max(36, ...ticks.map((v) => opts.fmt(v).length * 6.6 + 16))
  const left = 16 + pillW + 12
  const right = W - 16
  const top = 28
  const plotH = 280
  const bottom = top + plotH
  const H = bottom + 50
  const yAt = (v: number): number => bottom - (plotH * v) / max
  const slot = (right - left) / n
  const barW = Math.min(72, Math.max(8, slot * 0.62))
  const maxChars = Math.max(4, Math.floor((slot - 6) / 6.2))
  const parts: string[] = []
  ticks.forEach((v) => {
    const y = yAt(v).toFixed(1)
    // Baseline solid, the other grid lines dashed and recessive.
    parts.push(v === 0
      ? `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="#cbd5e1" stroke-width="1"/>`
      : `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="${GRID}" stroke-width="1" stroke-dasharray="5 4"/>`)
    const label = opts.fmt(v)
    const w = label.length * 6.6 + 16
    parts.push(`<rect x="${(left - 10 - w).toFixed(1)}" y="${(Number(y) - 9).toFixed(1)}" width="${w.toFixed(1)}" height="18" rx="9" fill="${PILL}"/>`)
    parts.push(`<text x="${(left - 10 - w / 2).toFixed(1)}" y="${(Number(y) + 4).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle" fill="${PILL_TEXT}">${esc(label)}</text>`)
  })
  opts.bars.forEach((b, i) => {
    const cx = left + slot * (i + 0.5)
    const x = cx - barW / 2
    const h = b.value > 0 ? Math.max(2, bottom - yAt(b.value)) : 0
    const y = bottom - h
    if (h > 0) {
      const r = Math.min(4, h, barW / 2)
      // Rounded top corners only; square at the baseline.
      const d = `M ${x.toFixed(1)} ${bottom} V ${(y + r).toFixed(1)} Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + r).toFixed(1)} ${y.toFixed(1)} H ${(x + barW - r).toFixed(1)} Q ${(x + barW).toFixed(1)} ${y.toFixed(1)} ${(x + barW).toFixed(1)} ${(y + r).toFixed(1)} V ${bottom} Z`
      parts.push(`<path d="${d}" fill="${b.color}" data-tip="${escTip(b.tip)}"/>`)
    }
    // A taller transparent hit target (whole slot column) for the hover.
    parts.push(`<rect x="${(cx - slot / 2 + 1).toFixed(1)}" y="${top}" width="${Math.max(1, slot - 2).toFixed(1)}" height="${plotH}" fill="transparent" data-tip="${escTip(b.tip)}" data-bar="${i}"/>`)
    parts.push(`<text x="${cx.toFixed(1)}" y="${(y - 6).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle" fill="${TEXT}">${esc(opts.fmt(b.value))}</text>`)
    wrapLabel(b.label, maxChars).forEach((line, j) => {
      parts.push(`<text x="${cx.toFixed(1)}" y="${bottom + 17 + j * 14}" font-size="11" text-anchor="middle" fill="${TEXT_2}">${esc(line)}</text>`)
    })
  })
  return frame(W, H, parts.join(''), opts.title)
}

/**
 * Stacked bars (one column per label, one segment per series, bottom-up in
 * series order) with the bar styling above: dashed grid, Y values in pills,
 * a 2 px surface gap between segments, rounded top, total on top of every
 * column; legend (series names) above the plot. Every segment has a hover text.
 */
export function stackedBarChartSvg(opts: {
  title: string
  labels: string[]
  tips: string[]
  rows: Row[]
  series: ChartSeries[]
  fmt: (n: number) => string
  totalLabel: string
  width?: number
  /** 100 % stacked (the mix): every column = 100 %, segments in %, tooltips with % and the count. */
  percent?: boolean
  pct?: (n: number) => string
}): string {
  const W = opts.width || 960
  const n = opts.labels.length || 1
  const raw = opts.rows.map((r) => opts.series.reduce((a, s) => a + seriesValue(r, s), 0))
  const pctFmt = opts.pct || ((x: number): string => `${Math.round(x * 10) / 10}%`)
  const share = (r: Row, i: number): Row =>
    Object.fromEntries(opts.series.flatMap((s) => s.keys).map((k) => [k, raw[i] ? (100 * num(r[k])) / raw[i] : 0]))
  const rows0 = opts.rows
  const rows = opts.percent ? rows0.map(share) : rows0
  const vfmt = opts.percent ? pctFmt : opts.fmt
  const totals = opts.percent ? raw.map((t) => (t ? 100 : 0)) : raw
  const { max, step } = opts.percent ? { max: 100, step: 25 } : niceScale(Math.max(...totals, 0), 4)
  const ticks: number[] = []
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v)
  const pillW = Math.max(36, ...ticks.map((v) => vfmt(v).length * 6.6 + 16))
  const left = 16 + pillW + 12
  const right = W - 16
  // Legend: wraps to as many lines as needed.
  const legend: string[] = []
  let lx = left
  let ly = 18
  for (const s of opts.series) {
    const w = 18 + s.label.length * 6.4 + 14
    if (lx + w > right && lx > left) {
      lx = left
      ly += 18
    }
    legend.push(`<rect x="${lx}" y="${ly - 9}" width="10" height="10" rx="2" fill="${s.color}"/><text x="${lx + 15}" y="${ly}" font-size="11" fill="${TEXT}">${esc(s.label)}</text>`)
    lx += w
  }
  const top = ly + 22
  const plotH = 220
  const bottom = top + plotH
  const H = bottom + 46
  const yAt = (v: number): number => bottom - (plotH * v) / max
  const slot = (right - left) / n
  const barW = Math.min(56, Math.max(8, slot * 0.6))
  const maxChars = Math.max(4, Math.floor((slot - 6) / 6.2))
  const parts: string[] = [...legend]
  ticks.forEach((v) => {
    const y = yAt(v).toFixed(1)
    parts.push(v === 0
      ? `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="#cbd5e1" stroke-width="1"/>`
      : `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="${GRID}" stroke-width="1" stroke-dasharray="5 4"/>`)
    const label = vfmt(v)
    const w = label.length * 6.6 + 16
    parts.push(`<rect x="${(left - 10 - w).toFixed(1)}" y="${(Number(y) - 9).toFixed(1)}" width="${w.toFixed(1)}" height="18" rx="9" fill="${PILL}"/>`)
    parts.push(`<text x="${(left - 10 - w / 2).toFixed(1)}" y="${(Number(y) + 4).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle" fill="${PILL_TEXT}">${esc(label)}</text>`)
  })
  rows.forEach((r, i) => {
    const cx = left + slot * (i + 0.5)
    const x = cx - barW / 2
    let base = bottom
    const segs = opts.series.map((s) => ({ s, v: seriesValue(r, s), count: seriesValue(rows0[i], s) })).filter((g) => g.v > 0)
    segs.forEach((g, j) => {
      const h = Math.max(1, (plotH * g.v) / max)
      const y = base - h
      const last = j === segs.length - 1
      const tip = escTip(`${opts.tips[i]}\n${g.s.label}: ${opts.percent ? `${pctFmt(g.v)} (${opts.fmt(g.count)})` : opts.fmt(g.v)}`)
      // 2 px surface gap on top of every segment below the last one.
      const gap = last ? 0 : Math.min(2, h / 2)
      if (last) {
        const rr = Math.min(4, h, barW / 2)
        parts.push(`<path d="M ${x.toFixed(1)} ${base.toFixed(1)} V ${(y + rr).toFixed(1)} Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + rr).toFixed(1)} ${y.toFixed(1)} H ${(x + barW - rr).toFixed(1)} Q ${(x + barW).toFixed(1)} ${y.toFixed(1)} ${(x + barW).toFixed(1)} ${(y + rr).toFixed(1)} V ${base.toFixed(1)} Z" fill="${g.s.color}" data-tip="${tip}"/>`)
      } else parts.push(`<rect x="${x.toFixed(1)}" y="${(y + gap).toFixed(1)}" width="${barW.toFixed(1)}" height="${(h - gap).toFixed(1)}" fill="${g.s.color}" data-tip="${tip}"/>`)
      base = y
    })
    if (!opts.percent) parts.push(`<text x="${cx.toFixed(1)}" y="${(yAt(totals[i]) - 6).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle" fill="${TEXT}">${esc(opts.fmt(totals[i]))}</text>`)
    wrapLabel(opts.labels[i], maxChars).forEach((line, j) => {
      parts.push(`<text x="${cx.toFixed(1)}" y="${bottom + 17 + j * 14}" font-size="11" text-anchor="middle" fill="${TEXT_2}">${esc(line)}</text>`)
    })
    // Column hit target: the column total.
    parts.push(`<rect x="${(cx - slot / 2 + 1).toFixed(1)}" y="${top}" width="${Math.max(1, slot - 2).toFixed(1)}" height="${(yAt(totals[i]) - top).toFixed(1)}" fill="transparent" data-tip="${escTip(`${opts.tips[i]}\n${opts.totalLabel}: ${opts.fmt(raw[i])}`)}"/>`)
  })
  return frame(W, H, parts.join(''), opts.title)
}

/**
 * Categorical colours (validated default palette, fixed order — never cycled):
 * one per wilayah / Status SLA value; a 9th value and beyond fold into "Lainnya" (grey).
 */
export const CATEGORICAL = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'] as const

export interface ShareItem { label: string; value: number; color: string }
/**
 * Donut slices: items under `minPct` % of the total fold into one "Lainnya"
 * slice (grey, last) — only when at least two fold (one small slice stays itself).
 */
export function foldSmall(items: ShareItem[], minPct: number, otherLabel: string): ShareItem[] {
  const total = items.reduce((a, b) => a + Math.max(0, b.value), 0)
  if (!total) return items
  const small = items.filter((x) => (100 * x.value) / total < minPct)
  if (small.length < 2) return items
  const keep = items.filter((x) => !small.includes(x))
  return [...keep, { label: otherLabel, value: small.reduce((a, b) => a + b.value, 0), color: OTHER_COLOR }]
}
/** Share items → the totals row + series pieChartSvg draws. */
export function shareSeries(items: ShareItem[]): { totals: Row; series: ChartSeries[] } {
  return {
    totals: Object.fromEntries(items.map((x, i) => [`s${i}`, x.value])),
    series: items.map((x, i) => ({ key: `s${i}`, label: x.label, color: x.color, keys: [`s${i}`] })),
  }
}

/**
 * Compare: one line per series (wilayah) on ONE canvas, one shared Y axis;
 * share = each month as the % of that month's total (lines then sum to 100 %).
 * Legend above; every point has a hover text.
 */
export function multiLineChartSvg(opts: {
  title: string
  labels: string[]
  tips: string[]
  series: Array<{ label: string; color: string; values: number[] }>
  fmt: (n: number) => string
  share?: boolean
  pct?: (n: number) => string
  width?: number
}): string {
  const W = opts.width || 960
  const n = opts.labels.length
  const pctFmt = opts.pct || ((x: number): string => `${Math.round(x * 10) / 10}%`)
  const sums = opts.labels.map((_, j) => opts.series.reduce((a, s) => a + (s.values[j] || 0), 0))
  const vals = opts.series.map((s) => s.values.map((v, j) => (opts.share ? (sums[j] ? (100 * (v || 0)) / sums[j] : 0) : v || 0)))
  const vfmt = opts.share ? pctFmt : opts.fmt
  const { max, step } = opts.share ? { max: 100, step: 25 } : niceScale(Math.max(0, ...vals.flat()), 4)
  const ticks: number[] = []
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v)
  const pillW = Math.max(36, ...ticks.map((v) => vfmt(v).length * 6.6 + 16))
  const left = 16 + pillW + 12
  const right = W - 24
  const legend: string[] = []
  let lx = left
  let ly = 18
  for (const s of opts.series) {
    const w = 26 + s.label.length * 6.4 + 14
    if (lx + w > right && lx > left) {
      lx = left
      ly += 18
    }
    legend.push(`<line x1="${lx}" x2="${lx + 16}" y1="${ly - 4}" y2="${ly - 4}" stroke="${s.color}" stroke-width="2"/><circle cx="${lx + 8}" cy="${ly - 4}" r="3" fill="${s.color}"/><text x="${lx + 22}" y="${ly}" font-size="11" fill="${TEXT}">${esc(s.label)}</text>`)
    lx += w
  }
  const top = ly + 20
  const plotH = 240
  const bottom = top + plotH
  const H = bottom + 34
  const xAt = (j: number): number => (n <= 1 ? (left + right) / 2 : left + ((right - left) * j) / (n - 1))
  const yAt = (v: number): number => bottom - (plotH * v) / max
  const parts: string[] = [...legend]
  ticks.forEach((v) => {
    const y = yAt(v).toFixed(1)
    parts.push(v === 0 ? `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="#cbd5e1" stroke-width="1"/>` : `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="${GRID}" stroke-width="1" stroke-dasharray="5 4"/>`)
    const label = vfmt(v)
    const w = label.length * 6.6 + 16
    parts.push(`<rect x="${(left - 10 - w).toFixed(1)}" y="${(Number(y) - 9).toFixed(1)}" width="${w.toFixed(1)}" height="18" rx="9" fill="${PILL}"/>`)
    parts.push(`<text x="${(left - 10 - w / 2).toFixed(1)}" y="${(Number(y) + 4).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle" fill="${PILL_TEXT}">${esc(label)}</text>`)
  })
  const every = Math.max(1, Math.ceil(n / 8))
  opts.labels.forEach((l, j) => {
    if (j % every === 0 || j === n - 1) parts.push(`<text x="${xAt(j).toFixed(1)}" y="${bottom + 16}" font-size="10" text-anchor="middle" fill="${TEXT_2}">${esc(l)}</text>`)
  })
  opts.series.forEach((s, i) => {
    const v = vals[i]
    if (n > 1) parts.push(`<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" points="${v.map((x, j) => `${xAt(j).toFixed(1)},${yAt(x).toFixed(1)}`).join(' ')}"/>`)
    v.forEach((x, j) => {
      const tip = `${s.label} · ${opts.tips[j]}: ${opts.share ? `${pctFmt(x)} (${opts.fmt(s.values[j] || 0)})` : opts.fmt(x)}`
      parts.push(`<circle cx="${xAt(j).toFixed(1)}" cy="${yAt(x).toFixed(1)}" r="4" fill="${s.color}" stroke="${SURFACE}" stroke-width="2" data-tip="${esc(tip)}"/>`)
    })
  })
  return frame(W, H, parts.join(''), opts.title)
}

/**
 * Combo bars + line WITHOUT a second Y axis: two panels on one X axis — the
 * bars (Jumlah resi / Berat volume) on top, the line (Rata-rata berat / Total
 * biaya) below, each with its own Y scale and title, so two measures of a
 * different scale never share (and misread) one axis.
 */
export function comboChartSvg(opts: {
  title: string
  labels: string[]
  tips: string[]
  bar: { label: string; values: number[]; fmt: (n: number) => string }
  line: { label: string; values: number[]; fmt: (n: number) => string }
  width?: number
}): string {
  const W = opts.width || 960
  const n = opts.labels.length || 1
  const scaleB = niceScale(Math.max(0, ...opts.bar.values), 4)
  const scaleL = niceScale(Math.max(0, ...opts.line.values.map((v) => v || 0)), 3)
  const ticksOf = (sc: { max: number; step: number }): number[] => {
    const t: number[] = []
    for (let v = 0; v <= sc.max + 1e-9; v += sc.step) t.push(v)
    return t
  }
  const pillW = Math.max(36, ...ticksOf(scaleB).map((v) => opts.bar.fmt(v).length * 6.6 + 16), ...ticksOf(scaleL).map((v) => opts.line.fmt(v).length * 6.6 + 16))
  const left = 16 + pillW + 12
  const right = W - 16
  const slot = (right - left) / n
  const barW = Math.min(56, Math.max(6, slot * 0.6))
  const xAt = (j: number): number => left + slot * (j + 0.5)
  const parts: string[] = []
  const axis = (sc: { max: number; step: number }, top: number, h: number, fmt: (n: number) => string): ((v: number) => number) => {
    const yAt = (v: number): number => top + h - (h * v) / sc.max
    ticksOf(sc).forEach((v) => {
      const y = yAt(v).toFixed(1)
      parts.push(v === 0 ? `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="#cbd5e1" stroke-width="1"/>` : `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="${GRID}" stroke-width="1" stroke-dasharray="5 4"/>`)
      const label = fmt(v)
      const w = label.length * 6.6 + 16
      parts.push(`<rect x="${(left - 10 - w).toFixed(1)}" y="${(Number(y) - 9).toFixed(1)}" width="${w.toFixed(1)}" height="18" rx="9" fill="${PILL}"/>`)
      parts.push(`<text x="${(left - 10 - w / 2).toFixed(1)}" y="${(Number(y) + 4).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle" fill="${PILL_TEXT}">${esc(label)}</text>`)
    })
    return yAt
  }
  // Panel 1: bars.
  const t1 = 30
  const h1 = 200
  parts.push(`<rect x="${left}" y="8" width="10" height="10" rx="2" fill="${BAR_COLORS[0]}"/><text x="${left + 15}" y="17" font-size="12" font-weight="700" fill="${TEXT}">${esc(opts.bar.label)}</text>`)
  const yB = axis(scaleB, t1, h1, opts.bar.fmt)
  opts.bar.values.forEach((v, j) => {
    const h = v > 0 ? Math.max(2, t1 + h1 - yB(v)) : 0
    const x = xAt(j) - barW / 2
    const y = t1 + h1 - h
    if (h > 0) {
      const r = Math.min(4, h, barW / 2)
      parts.push(`<path d="M ${x.toFixed(1)} ${t1 + h1} V ${(y + r).toFixed(1)} Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + r).toFixed(1)} ${y.toFixed(1)} H ${(x + barW - r).toFixed(1)} Q ${(x + barW).toFixed(1)} ${y.toFixed(1)} ${(x + barW).toFixed(1)} ${(y + r).toFixed(1)} V ${t1 + h1} Z" fill="${BAR_COLORS[0]}" data-tip="${escTip(`${opts.tips[j]}\n${opts.bar.label}: ${opts.bar.fmt(v)}`)}"/>`)
    }
  })
  // Panel 2: line, its own scale.
  const t2 = t1 + h1 + 44
  const h2 = 120
  parts.push(`<line x1="${left}" x2="${left + 16}" y1="${t2 - 22}" y2="${t2 - 22}" stroke="${CATEGORICAL[1]}" stroke-width="2"/><text x="${left + 21}" y="${t2 - 18}" font-size="12" font-weight="700" fill="${TEXT}">${esc(opts.line.label)}</text>`)
  const yL = axis(scaleL, t2, h2, opts.line.fmt)
  const pts = opts.line.values.map((v, j) => (v === null || v === undefined || !Number.isFinite(v) ? null : [xAt(j), yL(v)])) as Array<[number, number] | null>
  const drawn = pts.filter(Boolean) as Array<[number, number]>
  if (drawn.length > 1) parts.push(`<polyline fill="none" stroke="${CATEGORICAL[1]}" stroke-width="2" stroke-linejoin="round" points="${drawn.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}"/>`)
  pts.forEach((p, j) => {
    if (p) parts.push(`<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="4" fill="${CATEGORICAL[1]}" stroke="${SURFACE}" stroke-width="2" data-tip="${escTip(`${opts.tips[j]}\n${opts.line.label}: ${opts.line.fmt(opts.line.values[j])}`)}"/>`)
  })
  const maxChars = Math.max(4, Math.floor((slot - 6) / 6.2))
  opts.labels.forEach((l, j) => {
    wrapLabel(l, maxChars).forEach((line, k) => parts.push(`<text x="${xAt(j).toFixed(1)}" y="${t2 + h2 + 17 + k * 14}" font-size="11" text-anchor="middle" fill="${TEXT_2}">${esc(line)}</text>`))
  })
  return frame(W, t2 + h2 + 50, parts.join(''), opts.title)
}

/**
 * Horizontal bars (Top-N of a many-valued field): biggest first, name on the
 * left (≤ 28 characters), value at the end of the bar, dashed vertical grid with
 * the values in pills under the plot; each bar has a hover text.
 */
export function hbarChartSvg(opts: { title: string; bars: Bar[]; fmt: (n: number) => string; width?: number }): string {
  const W = opts.width || 960
  const n = opts.bars.length || 1
  const rowH = 26
  const labelW = 210
  const left = 16 + labelW
  const right = W - 70
  const top = 12
  const bottom = top + n * rowH
  const { max, step } = niceScale(Math.max(0, ...opts.bars.map((b) => b.value)), 4)
  const xAt = (v: number): number => left + ((right - left) * v) / max
  const parts: string[] = []
  for (let v = 0; v <= max + 1e-9; v += step) {
    const x = xAt(v).toFixed(1)
    parts.push(v === 0 ? `<line x1="${x}" x2="${x}" y1="${top}" y2="${bottom}" stroke="#cbd5e1" stroke-width="1"/>` : `<line x1="${x}" x2="${x}" y1="${top}" y2="${bottom}" stroke="${GRID}" stroke-width="1" stroke-dasharray="5 4"/>`)
    const label = opts.fmt(v)
    const w = label.length * 6.6 + 16
    parts.push(`<rect x="${(Number(x) - w / 2).toFixed(1)}" y="${bottom + 8}" width="${w.toFixed(1)}" height="18" rx="9" fill="${PILL}"/>`)
    parts.push(`<text x="${x}" y="${bottom + 21}" font-size="11" font-weight="600" text-anchor="middle" fill="${PILL_TEXT}">${esc(label)}</text>`)
  }
  opts.bars.forEach((b, i) => {
    const cy = top + rowH * (i + 0.5)
    const bh = 16
    const w = b.value > 0 ? Math.max(2, xAt(b.value) - left) : 0
    const name = b.label.length > 28 ? `${b.label.slice(0, 27)}…` : b.label
    parts.push(`<text x="${left - 8}" y="${(cy + 4).toFixed(1)}" font-size="11" text-anchor="end" fill="${TEXT}">${esc(name)}</text>`)
    if (w > 0) {
      const r = Math.min(4, w, bh / 2)
      const y = cy - bh / 2
      parts.push(`<path d="M ${left} ${y.toFixed(1)} H ${(left + w - r).toFixed(1)} Q ${(left + w).toFixed(1)} ${y.toFixed(1)} ${(left + w).toFixed(1)} ${(y + r).toFixed(1)} V ${(y + bh - r).toFixed(1)} Q ${(left + w).toFixed(1)} ${(y + bh).toFixed(1)} ${(left + w - r).toFixed(1)} ${(y + bh).toFixed(1)} H ${left} Z" fill="${b.color}" data-tip="${escTip(b.tip)}"/>`)
    }
    parts.push(`<rect x="16" y="${(cy - rowH / 2 + 1).toFixed(1)}" width="${(right - 16).toFixed(1)}" height="${rowH - 2}" fill="transparent" data-tip="${escTip(b.tip)}" data-hbar="${i}"/>`)
    parts.push(`<text x="${(left + w + 6).toFixed(1)}" y="${(cy + 4).toFixed(1)}" font-size="11" font-weight="600" fill="${TEXT}">${esc(opts.fmt(b.value))}</text>`)
  })
  return frame(W, bottom + 36, parts.join(''), opts.title)
}

/** Donut of the series share of the total, with a legend (value + %). */
export function pieChartSvg(opts: { title: string; totals: Row; series: ChartSeries[]; fmt: (n: number) => string; pct: (n: number) => string; totalLabel: string; width?: number }): string {
  const W = opts.width || 960
  const H = Math.max(300, 60 + opts.series.length * 26)
  const cx = 170
  const cy = H / 2
  const R = 120
  const r = 72
  const values = opts.series.map((s) => seriesValue(opts.totals, s))
  const total = values.reduce((a, b) => a + b, 0)
  const parts: string[] = []
  if (total > 0) {
    let a0 = -Math.PI / 2
    values.forEach((v, i) => {
      if (!v) return
      const s = opts.series[i]
      const tip = esc(`${s.label}: ${opts.fmt(v)} (${opts.pct((100 * v) / total)})`)
      if (v >= total) {
        parts.push(`<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${s.color}" stroke-width="${R - r}" data-tip="${tip}"/>`)
        return
      }
      const a1 = a0 + (2 * Math.PI * v) / total
      const large = a1 - a0 > Math.PI ? 1 : 0
      const p = (rad: number, a: number): string => `${(cx + rad * Math.cos(a)).toFixed(2)} ${(cy + rad * Math.sin(a)).toFixed(2)}`
      parts.push(`<path d="M ${p(R, a0)} A ${R} ${R} 0 ${large} 1 ${p(R, a1)} L ${p(r, a1)} A ${r} ${r} 0 ${large} 0 ${p(r, a0)} Z" fill="${s.color}" stroke="${SURFACE}" stroke-width="2" data-tip="${tip}"/>`)
      a0 = a1
    })
  }
  parts.push(`<text x="${cx}" y="${cy - 2}" font-size="20" font-weight="700" text-anchor="middle" fill="${TEXT}">${esc(opts.fmt(total))}</text>`)
  parts.push(`<text x="${cx}" y="${cy + 18}" font-size="11" text-anchor="middle" fill="${TEXT_2}">${esc(opts.totalLabel)}</text>`)
  const lx = cx + R + 60
  const ly = cy - (opts.series.length * 26) / 2 + 13
  opts.series.forEach((s, i) => {
    const y = ly + i * 26
    const v = values[i]
    parts.push(`<rect x="${lx}" y="${y - 10}" width="12" height="12" rx="3" fill="${s.color}"/>`)
    parts.push(`<text x="${lx + 20}" y="${y + 1}" font-size="13" fill="${TEXT}">${esc(s.label)}</text>`)
    parts.push(`<text x="${W - 24}" y="${y + 1}" font-size="13" text-anchor="end" fill="${TEXT_2}">${esc(`${opts.fmt(v)} · ${total ? opts.pct((100 * v) / total) : '—'}`)}</text>`)
  })
  return frame(W, H, parts.join(''), opts.title)
}

/** Intrinsic size of a built SVG (for rasterizing at its aspect ratio). */
export function svgSize(svg: string): { width: number; height: number } {
  const m = /viewBox="0 0 (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svg)
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 960, height: 400 }
}
