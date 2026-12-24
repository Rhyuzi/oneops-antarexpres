/**
 * Volume, Tier & Custom Data Analyzer — pure helpers (unit-tested in
 * tests/test-volume.js). The server (server/volume) owns the rules; the tier
 * check here mirrors server/volume/rules.js so the editor can flag a problem
 * while typing (the server validates again on save).
 */

export type DateBasis = 'transaksi' | 'manifest'
export type JobStatus = 'queued' | 'processing' | 'done' | 'failed'
export type MetricKind = 'int' | 'dec' | 'pct'

export const INVALID_TIER = 't_invalid'
export const UNMATCHED_TIER = 't_unmatched'
export const MAX_GROUP_BY = 4
export const MAX_MONTHS = 36

export interface Tier { id: string; label: string; min: number; max: number | null }

export interface PivotQuery {
  periodFrom: string
  periodTo: string
  wilayahId: number | null
  groupBy: string[]
  metrics: string[]
  filters: Record<string, string[]>
  sort?: string
  dir?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** "2026-11" of a date (local calendar). */
export function periodOf(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
}

/** "2026-11" shifted by n months ("2026-01", -1 → "2025-12"). */
export function addMonths(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number)
  const i = y * 12 + (m - 1) + n
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`
}

/**
 * Month name of a period in the UI language: "2026-11" → "November 2026"
 * (style 'short' → "Nov 2026"; style 'month' → "November", for tables whose
 * Periode column already carries the year — same as the export).
 */
export function monthName(period: string, lang: string, style: 'long' | 'short' | 'month' = 'long'): string {
  if (!isPeriod(period)) return ''
  const [y, m] = period.split('-').map(Number)
  const opts: Intl.DateTimeFormatOptions = style === 'month' ? { month: 'long', timeZone: 'UTC' } : { month: style, year: 'numeric', timeZone: 'UTC' }
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'id-ID', opts).format(Date.UTC(y, m - 1, 1))
}

/**
 * Wilayah + Periode together → hierarchy Wilayah (group 1) → Periode (group 2),
 * then the other fields in the chosen order (same rule as server/volume/query.js).
 */
export function orderGroupBy(list: string[]): string[] {
  if (!(list.includes('wilayah') && list.includes('period'))) return list
  return ['wilayah', 'period', ...list.filter((g) => g !== 'wilayah' && g !== 'period')]
}
/**
 * Two or more fields → group tree (server/volume/tree.js lays it out): field 1
 * the top group row, the next ones nested, the last one the rows.
 */
export const treeGrouped = (list: string[]): boolean => list.length >= 2

// ---------------------------------------------------------------------------
// Charts: what is drawn follows the APPLIED preset / fields / metrics
// (server/volume/chart.js reads the matching data).
// ---------------------------------------------------------------------------

export type ChartKind = 'line' | 'bar' | 'pie'
/** "tiers" = the weight tier charts; else one measure. */
export type ChartMetric = 'tiers' | 'grand_total' | 'sum_berat' | 'avg_berat' | 'sum_berat_volume' | 'sum_total_biaya'
export const CHART_MEASURES: ChartMetric[] = ['grand_total', 'sum_berat', 'avg_berat', 'sum_berat_volume', 'sum_total_biaya']
const isBucket = (k: string): boolean => k.startsWith('tier:') || k === INVALID_TIER || k === UNMATCHED_TIER

/** Per-wilayah charts? Every wilayah in scope + Periode chosen (same rule as the server). */
export const perWilayahCharts = (cfg: { wilayahId: number | null; groupBy: string[] }): boolean => !cfg.wilayahId && cfg.groupBy.includes('period')

export interface ChartPlan {
  /** Chart metrics in order: the tiers (when a tier column is chosen), then the chosen measures. */
  metrics: ChartMetric[]
  /** Chart types of each metric: tiers line / bar / pie; a measure line / bar (a share of an average means nothing). */
  kinds: Record<string, ChartKind[]>
  /** Charts per wilayah as well (and the collective one over every wilayah). */
  perWilayah: boolean
}
export function chartPlan(cfg: { wilayahId: number | null; groupBy: string[]; metrics: string[] }): ChartPlan {
  const metrics: ChartMetric[] = [...(cfg.metrics.some(isBucket) ? (['tiers'] as ChartMetric[]) : []), ...CHART_MEASURES.filter((m) => cfg.metrics.includes(m))]
  if (!metrics.length) metrics.push('grand_total')
  const kinds: Record<string, ChartKind[]> = {}
  for (const m of metrics) kinds[m] = m === 'tiers' ? ['line', 'bar', 'pie'] : ['line', 'bar']
  return { metrics, kinds, perWilayah: perWilayahCharts(cfg) }
}

export interface ExportChart { section: 'collective' | 'wilayah'; metric: ChartMetric; kind: ChartKind; wilayah?: string }
/**
 * Charts of an export: every collective chart of the plan (metric × type) and,
 * for .xlsx with per-wilayah charts, one chart per wilayah of the metric on
 * screen (bars per month; tiers stacked).
 */
export function exportChartList(plan: ChartPlan, activeMetric: ChartMetric, wilayahNames: string[], format: 'xlsx' | 'pdf' | 'csv'): ExportChart[] {
  if (format === 'csv') return []
  const out: ExportChart[] = plan.metrics.flatMap((metric) => plan.kinds[metric].map((kind) => ({ section: 'collective' as const, metric, kind })))
  const metric = plan.metrics.includes(activeMetric) ? activeMetric : plan.metrics[0]
  if (format === 'xlsx' && plan.perWilayah) for (const wilayah of wilayahNames) out.push({ section: 'wilayah', metric, kind: 'bar', wilayah })
  return out
}

export function monthsBetween(a: string, b: string): number {
  const [ya, ma] = a.split('-').map(Number)
  const [yb, mb] = b.split('-').map(Number)
  return (yb - ya) * 12 + (mb - ma) + 1
}

export const isPeriod = (s: string): boolean => /^\d{4}-(0[1-9]|1[0-2])$/.test(s)

/** null when the range is fine, else the i18n key of the problem. */
export function periodRangeProblem(from: string, to: string): 'volume.periodInvalid' | 'volume.periodOrder' | 'volume.periodTooLong' | null {
  if (!isPeriod(from) || !isPeriod(to)) return 'volume.periodInvalid'
  if (from > to) return 'volume.periodOrder'
  if (monthsBetween(from, to) > MAX_MONTHS) return 'volume.periodTooLong'
  return null
}

/** Toggle a group-by field; refused (unchanged) past MAX_GROUP_BY. */
export function toggleGroupBy(list: string[], key: string): string[] {
  if (list.includes(key)) return list.filter((k) => k !== key)
  if (list.length >= MAX_GROUP_BY) return list
  return [...list, key]
}

/** Toggle a metric, keeping the server's metric order; at least one stays. */
export function toggleMetric(list: string[], key: string, order: string[]): string[] {
  const next = list.includes(key) ? list.filter((k) => k !== key) : [...list, key]
  if (!next.length) return list
  return order.filter((k) => next.includes(k))
}

/** Keys of every tier bucket (tiers in order + invalid + unmatched). */
export const tierBucketKeys = (tiers: Tier[]): string[] => [...tiers.map((t) => `tier:${t.id}`), INVALID_TIER, UNMATCHED_TIER]

/** A preset's metrics with "tiers" expanded to the current tier buckets. */
export function expandMetrics(metrics: string[], tiers: Tier[]): string[] {
  return metrics.flatMap((m) => (m === 'tiers' ? tierBucketKeys(tiers) : [m]))
}

/** Flat GET params of a pivot query (filters as JSON). */
export function queryParams(q: PivotQuery): Record<string, string | number> {
  const p: Record<string, string | number> = {
    periodFrom: q.periodFrom,
    periodTo: q.periodTo,
    groupBy: q.groupBy.join(','),
    metrics: q.metrics.join(','),
  }
  if (q.wilayahId) p.wilayahId = q.wilayahId
  const filters = Object.fromEntries(Object.entries(q.filters).filter(([, v]) => v.length))
  if (Object.keys(filters).length) p.filters = JSON.stringify(filters)
  if (q.sort) p.sort = q.sort
  if (q.dir) p.dir = q.dir
  if (q.page) p.page = q.page
  if (q.pageSize) p.pageSize = q.pageSize
  return p
}

/** Grand total check of a tier record: every bucket. */
export function tierSum(buckets: Record<string, number>): number {
  return Object.values(buckets).reduce((s, n) => s + (Number(n) || 0), 0)
}

// ---------------------------------------------------------------------------
// Tier editor (mirror of server/volume/rules.js parseTier / validateTiers)
// ---------------------------------------------------------------------------

export type TierProblem =
  | { code: 'empty' | 'format' | 'min' | 'order'; text: string }
  | { code: 'overlap'; text: string; other: string }
  | { code: 'duplicate'; text: string }
  | { code: 'none' }
  | { code: 'too_many'; max: number }

const round2 = (n: number): number => Math.round(n * 100) / 100
const fmt = (n: number): string => String(round2(n)).replace(/\.0+$/, '')

/** "1-2" | "3" | "8+" (also "1 – 2 kg", ">=8", decimal comma) → tier, or a problem. */
export function parseTier(text: string): Tier | TierProblem {
  const raw = String(text ?? '').trim()
  const s = raw.toLowerCase().replace(/kg/g, '').replace(/,/g, '.').replace(/[–—]/g, '-').replace(/\s+/g, '')
  if (!s) return { code: 'empty', text: raw }
  const N = '(\\d+(?:\\.\\d+)?)'
  let m: RegExpExecArray | null
  let min: number
  let max: number | null
  if ((m = new RegExp(`^${N}-${N}$`).exec(s))) {
    min = Number(m[1])
    max = Number(m[2])
  } else if ((m = new RegExp(`^(?:${N}\\+|>=${N}|≥${N})$`).exec(s))) {
    min = Number(m[1] || m[2] || m[3])
    max = null
  } else if ((m = new RegExp(`^${N}$`).exec(s))) {
    min = Number(m[1])
    max = min
  } else return { code: 'format', text: raw }
  if (!(min > 0)) return { code: 'min', text: raw }
  if (max !== null && max < min) return { code: 'order', text: raw }
  if (min >= 1e8 || (max !== null && max >= 1e8)) return { code: 'format', text: raw }
  min = round2(min)
  max = max === null ? null : round2(max)
  const id = max === null ? `${fmt(min)}+` : max === min ? fmt(min) : `${fmt(min)}-${fmt(max)}`
  return { id, label: `${id} KG`, min, max }
}

const isTier = (x: Tier | TierProblem): x is Tier => 'id' in x

/** Validate a whole list → sorted tiers or every problem found. */
export function validateTiers(texts: string[], maxTiers = 100): { ok: true; tiers: Tier[] } | { ok: false; problems: TierProblem[] } {
  if (!texts.length) return { ok: false, problems: [{ code: 'none' }] }
  if (texts.length > maxTiers) return { ok: false, problems: [{ code: 'too_many', max: maxTiers }] }
  const problems: TierProblem[] = []
  const tiers: Tier[] = []
  for (const t of texts) {
    const r = parseTier(t)
    if (isTier(r)) tiers.push(r)
    else problems.push(r)
  }
  const hi = (t: Tier): number => (t.max === null ? Infinity : t.max)
  tiers.sort((a, b) => a.min - b.min || hi(a) - hi(b))
  for (let i = 0; i < tiers.length; i++) {
    for (let j = i + 1; j < tiers.length; j++) {
      if (tiers[i].id === tiers[j].id) problems.push({ code: 'duplicate', text: tiers[i].id })
      else if (tiers[i].min <= hi(tiers[j]) && tiers[j].min <= hi(tiers[i])) problems.push({ code: 'overlap', text: tiers[i].id, other: tiers[j].id })
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, tiers }
}

/** Gaps between consecutive tiers (Berat values that land in "outside the tiers"), e.g. "4-5" between 1-4 and 5.5+. */
export function tierGaps(tiers: Tier[]): string[] {
  const out: string[] = []
  for (let i = 1; i < tiers.length; i++) {
    const prev = tiers[i - 1]
    if (prev.max !== null && tiers[i].min > prev.max && round2(tiers[i].min - prev.max) > 1) out.push(`${fmt(prev.max)}–${fmt(tiers[i].min)}`)
  }
  return out
}

export const jobActive = (status: JobStatus): boolean => status === 'queued' || status === 'processing'

/** Bytes → "63.6 MB". */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1048576).toFixed(1)} MB`
}

/** Client-side size check before sending (the server checks again). */
export function uploadProblem(file: { name: string; size: number }, maxMb: number, exts: string[]): 'volume.fileTooLarge' | 'volume.fileType' | 'volume.fileEmpty' | null {
  const ext = file.name.toLowerCase().split('.').pop() || ''
  if (!exts.includes(ext)) return 'volume.fileType'
  if (!file.size) return 'volume.fileEmpty'
  if (file.size > maxMb * 1048576) return 'volume.fileTooLarge'
  return null
}
