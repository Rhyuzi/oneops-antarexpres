<script setup lang="ts">
/**
 * Volume, Tier & Custom Data Analyzer (volume.view).
 *
 *  - Upload LPB TSI files (volume.upload): the raw file goes to a server queue
 *    (one job at a time, streaming parser in a worker, temp file deleted);
 *    the page only polls job status, so the user can keep working or leave.
 *  - Weight tiers are dynamic (volume.manage_tiers): ranges, single values or
 *    "and up", any number. They apply at query time to the stored Berat, so a
 *    change recalculates every month, the pivot, the charts and the exports at once.
 *  - Monthly tier overview + a pivot with a field / metric picker, filters,
 *    presets (built-in + saved), line / bar / pie charts of the same selection,
 *    and .xlsx / .pdf (pivot + charts) / .csv export (volume.export).
 *  - The browser only ever gets aggregated rows (≤ 200 per page) — never raw LPB
 *    rows; the charts are drawn from aggregated chart data.
 *  - A leader hub is limited to its own wilayah (the server enforces it too).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  BarChart3,
  Loader2,
  Download,
  Filter,
  Layers,
  LineChart,
  Lock,
  PieChart,
  Plus,
  RefreshCw,
  Save,
  Scale,
  ShieldAlert,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-vue-next'
import LoadingButton from '../components/LoadingButton.vue'
import { useAsyncAction } from '../composables/useAsyncAction'
import { authStore } from '../stores/auth'
import { formatDate, formatDateTime, formatNumber, locale, t, type MessageKey } from '../i18n'
import { apiErrorMessage, localizeMessage } from '../i18n/systemMessages'
import {
  addMonths,
  expandMetrics,
  formatBytes,
  jobActive,
  periodOf,
  periodRangeProblem,
  tierBucketKeys,
  tierGaps,
  tierSum,
  toggleGroupBy,
  toggleMetric,
  uploadProblem,
  validateTiers,
  MAX_GROUP_BY,
  type DateBasis,
  type PivotQuery,
  type Tier,
  type TierProblem,
} from '../lib/volume'
import {
  deletePreset,
  exportPivot,
  getChart,
  getFieldValues,
  getPivot,
  getSnapshots,
  getTiers,
  getVolumeOptions,
  listJobs,
  listPresets,
  savePreset,
  saveTiers,
  uploadLpb,
  type ChartData,
  type ChartImage,
  type ExportFormat,
  type PivotResult,
  type TierState,
  type VolumeJob,
  type VolumeOptions,
  type VolumePreset,
  type VolumeSnapshot,
} from '../lib/volumeApi'
import { barChartSvg, categoryBars, chartSeries, lineChartSvg, pieChartSvg, tierBars, seriesValue, svgSize, TIER_RAMP, type ChartLabels, type ChartSeries, type Row } from '../lib/volumeChart'

const canUpload = computed(() => authStore.can('volume.upload'))
const canExport = computed(() => authStore.can('volume.export'))

const options = ref<VolumeOptions | null>(null)
const optionsError = ref('')
const scopeMissing = computed(() => options.value?.scope.mode === 'missing')
const locked = computed(() => options.value?.scope.mode === 'scoped')
const lockedName = computed(() => (options.value?.scope.mode === 'scoped' ? options.value.scope.wilayahName || '' : ''))
const tiers = computed<Tier[]>(() => options.value?.tiers || [])
const bucketKeys = computed(() => tierBucketKeys(tiers.value))
const metricOrder = computed(() => (options.value ? options.value.metrics.map((m) => m.key) : []))
const metricKind = (key: string): string => options.value?.metrics.find((m) => m.key === key)?.kind || 'int'
const tierMetrics = computed(() => metricOrder.value.filter((k) => bucketKeys.value.includes(k)))
// Only metrics with a label: a backend that still sends a removed metric never shows a raw key.
const hasLabel = (k: string): boolean => t(`volume.metrics.${k}` as MessageKey) !== `volume.metrics.${k}`
const otherMetrics = computed(() => metricOrder.value.filter((k) => !bucketKeys.value.includes(k) && hasLabel(k)))

const dimLabel = (key: string): string => t(`volume.dims.${key}` as MessageKey)
function metricLabel(key: string): string {
  if (key.startsWith('tier:')) {
    const tier = tiers.value.find((x) => `tier:${x.id}` === key)
    return tier ? tier.label : `${key.slice(5)} KG`
  }
  return t(`volume.metrics.${key}` as MessageKey)
}
const fieldLabel = (key: string): string => (metricOrder.value.includes(key) ? metricLabel(key) : dimLabel(key))

// ---------------------------------------------------------------------------
// Pivot state
// ---------------------------------------------------------------------------

const thisMonth = periodOf(new Date())
const wilayahId = ref<number | null>(null)
const periodFrom = ref(addMonths(thisMonth, -5))
const periodTo = ref(thisMonth)
const groupBy = ref<string[]>(['period'])
const metrics = ref<string[]>([])
const filters = ref<Record<string, string[]>>({})
const sort = ref('')
const dir = ref<'asc' | 'desc' | ''>('')
const page = ref(1)
const pageSize = 50
const rangeProblem = computed(() => periodRangeProblem(periodFrom.value, periodTo.value))

const query = computed<PivotQuery>(() => ({
  periodFrom: periodFrom.value,
  periodTo: periodTo.value,
  wilayahId: wilayahId.value,
  groupBy: groupBy.value,
  metrics: metrics.value,
  filters: filters.value,
  sort: sort.value || undefined,
  dir: dir.value || undefined,
  page: page.value,
  pageSize,
}))

const result = ref<PivotResult | null>(null)
const pivotError = ref('')
const loadingPivot = ref(false)
let pivotSeq = 0
async function loadPivot(): Promise<void> {
  if (!options.value || scopeMissing.value || rangeProblem.value || !metrics.value.length) return
  const seq = ++pivotSeq
  loadingPivot.value = true
  pivotError.value = ''
  try {
    const r = await getPivot(query.value)
    if (seq === pivotSeq) result.value = r
  } catch (err) {
    if (seq === pivotSeq) pivotError.value = apiErrorMessage(err, 'volume.loadFailed')
  } finally {
    if (seq === pivotSeq) loadingPivot.value = false
  }
}
const pages = computed(() => (result.value ? Math.max(1, Math.ceil(result.value.total / result.value.pageSize)) : 1))
const columns = computed(() => [...groupBy.value, ...metrics.value])

function formatMetric(key: string, v: unknown): string {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  const kind = metricKind(key)
  if (kind === 'pct') return `${formatNumber(n, { maximumFractionDigits: 2 })}%`
  if (kind === 'dec') return formatNumber(n, { maximumFractionDigits: 2 })
  return formatNumber(n)
}
function formatField(key: string, v: unknown): string {
  if (v === '' || v === null || v === undefined) return key === 'berat' ? metricLabel('t_invalid') : t('volume.emptyValue')
  return String(v)
}
const formatCell = (key: string, v: unknown): string => (metricOrder.value.includes(key) ? formatMetric(key, v) : formatField(key, v))

function setSort(key: string): void {
  if (busy.value) return
  markPending(`sort:${key}`)
  if (sort.value === key) dir.value = dir.value === 'asc' ? 'desc' : 'asc'
  else {
    sort.value = key
    dir.value = metricOrder.value.includes(key) ? 'desc' : 'asc'
  }
}
function onToggleGroup(key: string): void {
  if (busy.value) return
  markPending(`field:${key}`)
  groupBy.value = toggleGroupBy(groupBy.value, key)
  if (!columns.value.includes(sort.value)) sort.value = ''
}
function onToggleMetric(key: string): void {
  if (busy.value) return
  markPending(`metric:${key}`)
  metrics.value = toggleMetric(metrics.value, key, metricOrder.value)
  if (!columns.value.includes(sort.value)) sort.value = ''
}
const allTiersOn = computed(() => tierMetrics.value.every((k) => metrics.value.includes(k)))
function onToggleAllTiers(): void {
  if (busy.value) return
  markPending('metric:tiers')
  const rest = metrics.value.filter((k) => !tierMetrics.value.includes(k))
  const next = allTiersOn.value ? rest : [...rest, ...tierMetrics.value]
  metrics.value = metricOrder.value.filter((k) => (next.length ? next : ['grand_total']).includes(k))
  if (!columns.value.includes(sort.value)) sort.value = ''
}
const groupFull = computed(() => groupBy.value.length >= MAX_GROUP_BY)
const groupKeys = computed(() => ['period', 'wilayah', 'berat', ...(options.value ? options.value.dimensions.map((d) => d.key) : [])])

// Filters: one field at a time picks values from the aggregated data.
const filterDim = ref('')
const filterSearch = ref('')
const filterValues = ref<Array<{ value: string; rows: number }>>([])
const filterLoading = ref(false)
async function loadFilterValues(): Promise<void> {
  if (!filterDim.value || rangeProblem.value) {
    filterValues.value = []
    return
  }
  filterLoading.value = true
  try {
    filterValues.value = await getFieldValues({ ...query.value, page: undefined, pageSize: undefined }, filterDim.value, filterSearch.value.trim())
  } catch (err) {
    pivotError.value = apiErrorMessage(err, 'volume.loadFailed')
  } finally {
    filterLoading.value = false
  }
}
function toggleFilterValue(dim: string, value: string): void {
  if (busy.value) return
  markPending(`filter:${dim}:${value}`)
  const cur = filters.value[dim] || []
  const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value]
  const copy = { ...filters.value }
  if (next.length) copy[dim] = next
  else delete copy[dim]
  filters.value = copy
}
function clearFilter(dim: string): void {
  if (busy.value) return
  markPending(`filter:${dim}`)
  const copy = { ...filters.value }
  delete copy[dim]
  filters.value = copy
}
const activeFilters = computed(() => Object.entries(filters.value).filter(([, v]) => v.length))

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

const presets = ref<VolumePreset[]>([])
const presetName = ref('')
const presetShared = ref(false)
const presetNotice = ref<{ kind: 'error' | 'success'; text: string } | null>(null)
function applyPreset(p: { groupBy: string[]; metrics: string[]; filters?: Record<string, string[]> }, key: string): void {
  if (busy.value) return
  markPending(`preset:${key}`)
  groupBy.value = p.groupBy.filter((k) => groupKeys.value.includes(k)).slice(0, MAX_GROUP_BY)
  const wanted = expandMetrics(p.metrics, tiers.value)
  const known = metricOrder.value.filter((k) => wanted.includes(k))
  metrics.value = known.length ? known : [...(options.value?.defaultMetrics || [])]
  filters.value = p.filters ? { ...p.filters } : {}
  sort.value = ''
  dir.value = ''
}
async function loadPresets(): Promise<void> {
  try {
    presets.value = await listPresets()
  } catch {
    presets.value = []
  }
}
const savePresetAction = useAsyncAction(async (): Promise<void> => {
  presetNotice.value = null
  try {
    const p = await savePreset({ name: presetName.value, groupBy: groupBy.value, metrics: metrics.value, filters: filters.value, shared: presetShared.value })
    presetNotice.value = { kind: 'success', text: t('volume.presetSaved', { name: p.name }) }
    presetName.value = ''
    await loadPresets()
  } catch (err) {
    presetNotice.value = { kind: 'error', text: apiErrorMessage(err, 'volume.presetFailed') }
  }
})
async function removePreset(p: VolumePreset): Promise<void> {
  presetNotice.value = null
  try {
    await deletePreset(p.id)
    await loadPresets()
  } catch (err) {
    presetNotice.value = { kind: 'error', text: apiErrorMessage(err, 'volume.presetFailed') }
  }
}

// ---------------------------------------------------------------------------
// Weight tiers (dynamic)
// ---------------------------------------------------------------------------

const tierState = ref<TierState | null>(null)
const canManageTiers = computed(() => Boolean(tierState.value?.canManage))
const tierDraft = ref<string[]>([])
const tierNotice = ref<{ kind: 'error' | 'success'; text: string } | null>(null)
const draftLines = computed(() => tierDraft.value.map((s) => s.trim()).filter(Boolean))
const maxTiers = computed(() => options.value?.limits.maxTiers || 100)
const tierCheck = computed(() => validateTiers(draftLines.value, maxTiers.value))
const draftTiers = computed<Tier[]>(() => (tierCheck.value.ok ? tierCheck.value.tiers : []))
const tierProblems = computed<TierProblem[]>(() => (tierCheck.value.ok ? [] : tierCheck.value.problems))
const tierGapList = computed(() => tierGaps(draftTiers.value))
const tiersDirty = computed(() => draftLines.value.join('|') !== tiers.value.map((x) => x.id).join('|'))
function problemText(p: TierProblem): string {
  const key = `volume.tierProblems.${p.code}` as MessageKey
  if (p.code === 'overlap') return t(key, { text: p.text, other: p.other })
  if (p.code === 'too_many') return t(key, { max: p.max })
  if (p.code === 'none') return t(key)
  return t(key, { text: p.text })
}
function resetTierDraft(): void {
  tierDraft.value = tiers.value.map((x) => x.id)
}
function addTierLine(): void {
  if (tierDraft.value.length < maxTiers.value) tierDraft.value = [...tierDraft.value, '']
}
function removeTierLine(i: number): void {
  tierDraft.value = tierDraft.value.filter((_, j) => j !== i)
}
async function loadTierState(): Promise<void> {
  try {
    tierState.value = await getTiers()
  } catch {
    tierState.value = null
  }
}
const saveTiersAction = useAsyncAction(async (): Promise<void> => {
  tierNotice.value = null
  if (!tierCheck.value.ok) return
  const before = tiers.value
  const hadAll = tierBucketKeys(before).every((k) => metrics.value.includes(k))
  try {
    const saved = await saveTiers(draftLines.value)
    tierNotice.value = { kind: 'success', text: t('volume.tiersSaved', { tiers: saved.map((x) => x.label).join(', ') }) }
    // Options (new metric catalog) and the monthly breakdown are swapped in together,
    // so the table never shows the new tier columns over the old numbers.
    const [opts, snaps] = await Promise.all([getVolumeOptions(), getSnapshots({ wilayahId: wilayahId.value }).catch(() => snapshots.value)])
    options.value = opts
    snapshots.value = snaps
    await loadTierState()
    // Keep the selection: every tier when every tier was chosen, else the tiers that still exist.
    const keep = metrics.value.filter((k) => metricOrder.value.includes(k))
    const next = hadAll ? [...keep, ...tierMetrics.value] : keep
    metrics.value = metricOrder.value.filter((k) => next.includes(k))
    if (!metrics.value.length) metrics.value = [...opts.defaultMetrics]
    if (!columns.value.includes(sort.value)) sort.value = ''
    resetTierDraft()
    await Promise.all([loadPivot(), loadChart()])
  } catch (err) {
    tierNotice.value = { kind: 'error', text: apiErrorMessage(err, 'volume.tiersFailed') }
  }
})

// ---------------------------------------------------------------------------
// Charts (aggregated chart data → SVG; rasterized for the export)
// ---------------------------------------------------------------------------

type ChartKind = 'line' | 'bar' | 'pie'
const chartKinds: ChartKind[] = ['line', 'bar', 'pie']
const chartTab = ref<ChartKind>('line')
const chartData = ref<ChartData | null>(null)
const chartError = ref('')
const loadingChart = ref(false)
let chartSeq = 0
async function loadChart(): Promise<void> {
  if (!options.value || scopeMissing.value || rangeProblem.value || !metrics.value.length) return
  const seq = ++chartSeq
  loadingChart.value = true
  chartError.value = ''
  try {
    const d = await getChart({ ...query.value, page: undefined, pageSize: undefined, sort: undefined, dir: undefined })
    if (seq === chartSeq) chartData.value = d
  } catch (err) {
    if (seq === chartSeq) chartError.value = apiErrorMessage(err, 'volume.chartLoadFailed')
  } finally {
    if (seq === chartSeq) loadingChart.value = false
  }
}

// ---------------------------------------------------------------------------
// Busy state: while the pivot / chart (or a tier save) is recalculating, the
// old numbers stay dimmed under a "please wait" overlay, the control that
// started it shows a spinner, and the other triggers are disabled (no double
// requests, and an export always uses the latest render).
// ---------------------------------------------------------------------------

const busy = computed(() => loadingPivot.value || loadingChart.value || saveTiersAction.pending)
const pendingKey = ref<string | null>(null)
/** Remember which chip / checkbox started a load; cleared when the load ends (or none started). */
function markPending(key: string): void {
  pendingKey.value = key
  nextTick(() => {
    if (!busy.value) pendingKey.value = null
  })
}
watch(busy, (b) => {
  if (!b) pendingKey.value = null
})

const chartLabels = computed<ChartLabels>(() => ({
  invalid: metricLabel('t_invalid'),
  unmatched: metricLabel('t_unmatched'),
  folded: (min: string) => t('volume.chartFolded', { min }),
  other: t('volume.chartOther'),
  empty: t('volume.emptyValue'),
  total: metricLabel('grand_total'),
}))
const series = computed<ChartSeries[]>(() => (chartData.value ? chartSeries(chartData.value.tiers, chartData.value.totals, chartLabels.value) : []))
const chartFolded = computed(() => (chartData.value ? chartData.value.tiers.length > TIER_RAMP.length : false))
const chartHasData = computed(() => Boolean(chartData.value && Number(chartData.value.totals.grand_total) > 0))
const fmtCount = (n: number): string => formatNumber(n, { maximumFractionDigits: 1 })
const fmtPct = (n: number): string => `${formatNumber(n, { maximumFractionDigits: 1 })}%`

const barDim = computed(() => chartData.value?.byCategory?.dim || null)
const barCategories = computed<{ names: string[]; rows: Row[] }>(() => {
  const c = chartData.value?.byCategory
  if (!c) return { names: [], rows: [] }
  const names = c.rows.map((r) => formatField(c.dim, r[c.dim]))
  const rows: Row[] = [...c.rows]
  if (c.other) {
    names.push(t('volume.chartOther'))
    rows.push(c.other)
  }
  return { names, rows }
})
const chartTitles = computed<Record<ChartKind, string>>(() => ({
  line: t('volume.chartLineTitle'),
  bar: barDim.value ? t('volume.chartBarTitle', { field: dimLabel(barDim.value) }) : t('volume.chartBarTierTitle'),
  pie: t('volume.chartPieTitle'),
}))

function buildSvg(kind: ChartKind): string | null {
  const d = chartData.value
  if (!d || !chartHasData.value || !series.value.length) return null
  if (kind === 'line') {
    return lineChartSvg({ title: chartTitles.value.line, periods: d.byPeriod.map((r) => String(r.period)), rows: d.byPeriod, series: series.value, fmt: fmtCount })
  }
  if (kind === 'bar') {
    // A grouped field (other than Period): one bar per value; else one bar per tier.
    const bars = barDim.value
      ? categoryBars({ names: barCategories.value.names, rows: barCategories.value.rows, series: series.value, otherLast: Boolean(d.byCategory?.other), fmt: fmtCount, totalLabel: metricLabel('grand_total') })
      : tierBars({ totals: d.totals, series: series.value, fmt: fmtCount, pct: fmtPct })
    if (!bars.length) return null
    return barChartSvg({ title: chartTitles.value.bar, bars, fmt: fmtCount })
  }
  return pieChartSvg({ title: chartTitles.value.pie, totals: d.totals, series: series.value, fmt: fmtCount, pct: fmtPct, totalLabel: metricLabel('grand_total') })
}
const currentSvg = computed(() => buildSvg(chartTab.value))
watch(currentSvg, () => (tip.value = null))

/** Rows of the accessible data table under the chart (same numbers as the chart). */
const chartTable = computed<{ head: string; rows: Array<{ name: string; values: number[] }> }>(() => {
  const d = chartData.value
  if (!d) return { head: '', rows: [] }
  const line = (name: string, r: Row): { name: string; values: number[] } => ({ name, values: series.value.map((s) => seriesValue(r, s)) })
  if (chartTab.value === 'line') return { head: dimLabel('period'), rows: d.byPeriod.map((r) => line(String(r.period), r)) }
  if (chartTab.value === 'bar' && barDim.value) return { head: barDim.value ? dimLabel(barDim.value) : '', rows: barCategories.value.rows.map((r, i) => line(barCategories.value.names[i], r)) }
  return { head: '', rows: [line(metricLabel('grand_total'), d.totals)] }
})

// Hover tooltip: every mark carries its own text in data-tip.
const tip = ref<{ text: string; x: number; y: number } | null>(null)
const chartBox = ref<HTMLElement | null>(null)
function onChartMove(e: MouseEvent): void {
  const el = (e.target as Element | null)?.closest?.('[data-tip]')
  if (!el || !chartBox.value) {
    tip.value = null
    return
  }
  const box = chartBox.value.getBoundingClientRect()
  tip.value = { text: el.getAttribute('data-tip') || '', x: e.clientX - box.left, y: e.clientY - box.top }
}

/** SVG → canvas → base64 PNG / JPEG (scale 2, ≤ 4000 px a side as the server allows). */
function rasterize(svg: string): Promise<{ png: string; jpeg: string }> {
  return new Promise((resolve, reject) => {
    const { width, height } = svgSize(svg)
    const scale = Math.min(2, 4000 / width, 4000 / height)
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        reject(new Error('canvas'))
        return
      }
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      const strip = (url: string): string => url.slice(url.indexOf(',') + 1)
      resolve({ png: strip(canvas.toDataURL('image/png')), jpeg: strip(canvas.toDataURL('image/jpeg', 0.9)) })
    }
    img.onerror = () => reject(new Error('image'))
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  })
}
async function chartImages(format: ExportFormat): Promise<ChartImage[]> {
  const out: ChartImage[] = []
  for (const kind of chartKinds) {
    const svg = buildSvg(kind)
    if (!svg) continue
    const img = await rasterize(svg)
    out.push(format === 'pdf' ? { title: chartTitles.value[kind], jpeg: img.jpeg } : { title: chartTitles.value[kind], png: img.png })
  }
  return out
}

// ---------------------------------------------------------------------------
// Export (aggregated, selective, with the charts)
// ---------------------------------------------------------------------------

const exportNotice = ref('')
const includeCharts = ref(true)
const preparingCharts = ref(false)
const exportAction = useAsyncAction(async (format: ExportFormat): Promise<void> => {
  exportNotice.value = ''
  if (busy.value) return
  try {
    let charts: ChartImage[] = []
    if (format !== 'csv' && includeCharts.value) {
      preparingCharts.value = true
      try {
        charts = await chartImages(format)
      } finally {
        preparingCharts.value = false
      }
    }
    await exportPivot(query.value, format, locale.value, charts)
  } catch (err) {
    exportNotice.value = apiErrorMessage(err, 'volume.exportFailed')
  }
})

// ---------------------------------------------------------------------------
// Monthly overview (snapshots)
// ---------------------------------------------------------------------------

const snapshots = ref<VolumeSnapshot[]>([])
async function loadSnapshots(): Promise<void> {
  if (!options.value || scopeMissing.value) return
  try {
    snapshots.value = await getSnapshots({ wilayahId: wilayahId.value })
  } catch (err) {
    pivotError.value = apiErrorMessage(err, 'volume.loadFailed')
  }
}

// ---------------------------------------------------------------------------
// Upload queue
// ---------------------------------------------------------------------------

const uploadWilayah = ref<number | null>(null)
const dateBasis = ref<DateBasis>('transaksi')
const lpbFile = ref<File | null>(null)
const lpbInput = ref<HTMLInputElement | null>(null)
const uploadPct = ref(0)
const uploadNotice = ref<{ kind: 'error' | 'success'; text: string } | null>(null)
const jobs = ref<VolumeJob[]>([])
const anyActive = computed(() => jobs.value.some((j) => jobActive(j.status)))

function onLpbFile(e: Event): void {
  const f = (e.target as HTMLInputElement).files?.[0] || null
  lpbFile.value = f
  uploadNotice.value = null
  if (f && options.value) {
    const problem = uploadProblem(f, options.value.limits.maxUploadMb, ['xlsx', 'csv'])
    if (problem) uploadNotice.value = { kind: 'error', text: t(problem, { max: options.value.limits.maxUploadMb }) }
  }
}
const uploadAction = useAsyncAction(async (): Promise<void> => {
  const f = lpbFile.value
  const w = locked.value && options.value?.scope.wilayahId ? options.value.scope.wilayahId : uploadWilayah.value
  if (!f || !w || !options.value) return
  const problem = uploadProblem(f, options.value.limits.maxUploadMb, ['xlsx', 'csv'])
  if (problem) {
    uploadNotice.value = { kind: 'error', text: t(problem, { max: options.value.limits.maxUploadMb }) }
    return
  }
  uploadNotice.value = null
  uploadPct.value = 0
  try {
    await uploadLpb(f, { wilayahId: w, dateBasis: dateBasis.value }, (p) => (uploadPct.value = p))
    uploadNotice.value = { kind: 'success', text: t('volume.uploadQueued', { name: f.name }) }
    lpbFile.value = null
    if (lpbInput.value) lpbInput.value.value = ''
    await refreshJobs()
  } catch (err) {
    uploadNotice.value = { kind: 'error', text: apiErrorMessage(err, 'volume.uploadFailed') }
  } finally {
    uploadPct.value = 0
  }
})

let pollTimer: ReturnType<typeof setTimeout> | null = null
let wasActive = false
async function refreshJobs(): Promise<void> {
  try {
    jobs.value = await listJobs()
  } catch {
    /* the panel keeps the last list */
  }
  const active = anyActive.value
  if (wasActive && !active) await Promise.all([loadSnapshots(), loadPivot(), loadChart()]) // a job just finished
  wasActive = active
  schedulePoll()
}
function schedulePoll(): void {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = anyActive.value ? setTimeout(refreshJobs, 2000) : null
}

const statusClass: Record<string, string> = {
  queued: 'bg-slate-100 text-slate-700',
  processing: 'bg-sky-100 text-sky-800',
  done: 'bg-emerald-100 text-emerald-800',
  failed: 'bg-rose-100 text-rose-800',
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

onMounted(async () => {
  try {
    options.value = await getVolumeOptions()
    metrics.value = [...options.value.defaultMetrics]
    if (options.value.scope.mode === 'scoped' && options.value.scope.wilayahId) {
      wilayahId.value = options.value.scope.wilayahId
    }
    if (options.value.wilayah.length === 1) uploadWilayah.value = options.value.wilayah[0].id
    resetTierDraft()
  } catch (err) {
    optionsError.value = apiErrorMessage(err, 'volume.loadFailed')
    return
  }
  if (scopeMissing.value) return
  await Promise.all([loadPivot(), loadChart(), loadSnapshots(), loadPresets(), loadTierState(), refreshJobs()])
})
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
})

watch([periodFrom, periodTo, wilayahId, groupBy, metrics, filters], () => {
  page.value = 1
  loadPivot()
})
// The chart data does not depend on the chosen metrics (always every tier bucket).
watch([periodFrom, periodTo, wilayahId, groupBy, filters], () => loadChart())
watch([sort, dir, page], () => loadPivot())
watch(wilayahId, () => loadSnapshots())
watch(filterDim, () => {
  filterSearch.value = ''
  loadFilterValues()
})
let searchTimer: ReturnType<typeof setTimeout> | null = null
watch(filterSearch, () => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(loadFilterValues, 300)
})

const jobStatusLabel = (s: string): string => t(`volume.jobStatus.${s}` as MessageKey)
const chartIcons = { line: LineChart, bar: BarChart3, pie: PieChart }
</script>

<template>
  <div class="space-y-6">
    <div>
      <h1 class="flex items-center gap-2 text-xl font-bold text-slate-900">
        <BarChart3 :size="22" class="text-brand-600" /> {{ t('volume.title') }}
      </h1>
      <p class="mt-1 text-sm text-slate-500">{{ t('volume.subtitle') }}</p>
    </div>

    <p v-if="optionsError" class="rounded-xl bg-rose-50 p-4 text-sm text-rose-700" data-testid="volume-options-error">{{ optionsError }}</p>

    <section v-if="scopeMissing" class="card flex items-start gap-3 border-2 border-rose-200 bg-rose-50 p-5 text-rose-800" data-testid="volume-scope-missing">
      <ShieldAlert :size="22" class="mt-0.5 shrink-0" />
      <div>
        <p class="text-base font-bold">{{ t('loaderScan.scopeMissingTitle') }}</p>
        <p class="mt-1 text-sm">{{ t('volume.scopeMissing') }}</p>
      </div>
    </section>

    <template v-else-if="options">
      <!-- Upload + weight tiers -->
      <div class="grid gap-6 xl:grid-cols-2">
        <section v-if="canUpload" class="card space-y-4 p-5" data-testid="volume-upload">
          <div>
            <h2 class="flex items-center gap-2 text-base font-bold text-slate-900"><Upload :size="18" class="text-brand-600" /> {{ t('volume.uploadTitle') }}</h2>
            <p class="mt-1 text-xs text-slate-500">{{ t('volume.uploadHint', { max: options.limits.maxUploadMb }) }}</p>
          </div>
          <div class="grid gap-4 md:grid-cols-2">
            <div>
              <label class="label" for="volume-upload-wilayah">{{ t('loaderScan.wilayah') }}</label>
              <div v-if="locked" class="input flex items-center gap-2 bg-sky-50 font-semibold text-sky-900" data-testid="volume-upload-wilayah-locked">
                <Lock :size="14" class="shrink-0 text-brand-500" /><span class="truncate">{{ lockedName }}</span>
              </div>
              <select v-else id="volume-upload-wilayah" v-model="uploadWilayah" class="input" data-testid="volume-upload-wilayah">
                <option :value="null" disabled>{{ t('volume.chooseWilayah') }}</option>
                <option v-for="w in options.wilayah" :key="w.id" :value="w.id">{{ w.name }}</option>
              </select>
            </div>
            <div>
              <label class="label" for="volume-date-basis">{{ t('volume.dateBasis') }}</label>
              <select id="volume-date-basis" v-model="dateBasis" class="input" data-testid="volume-date-basis">
                <option value="transaksi">{{ t('volume.dateBasisTransaksi') }}</option>
                <option value="manifest">{{ t('volume.dateBasisManifest') }}</option>
              </select>
            </div>
          </div>
          <input ref="lpbInput" type="file" accept=".xlsx,.csv" class="block w-full text-sm" data-testid="volume-upload-file" @change="onLpbFile" />
          <p v-if="lpbFile" class="text-xs text-slate-500">{{ lpbFile.name }} · {{ formatBytes(lpbFile.size) }}</p>
          <div v-if="uploadAction.pending" class="h-2 overflow-hidden rounded-full bg-slate-100" data-testid="volume-upload-progress">
            <div class="h-full bg-brand-600 transition-all" :style="{ width: `${uploadPct}%` }" />
          </div>
          <p class="rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900">{{ t('volume.replaceNote') }}</p>
          <div class="flex flex-wrap items-center gap-3">
            <LoadingButton
              class="btn btn-primary"
              :loading="uploadAction.pending"
              :loading-text="t('volume.uploading', { pct: uploadPct })"
              :disabled="!lpbFile || (!locked && !uploadWilayah)"
              data-testid="volume-upload-submit"
              @click="uploadAction.run()"
            >
              <Upload :size="16" /> {{ t('volume.uploadSubmit') }}
            </LoadingButton>
          </div>
          <p v-if="uploadNotice" class="rounded-lg px-3 py-2 text-sm" :class="uploadNotice.kind === 'error' ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-800'" data-testid="volume-upload-notice">{{ uploadNotice.text }}</p>
        </section>

        <section class="card space-y-4 p-5" :class="canUpload ? '' : 'xl:col-span-2'" data-testid="volume-tiers">
          <div>
            <h2 class="flex items-center gap-2 text-base font-bold text-slate-900"><Scale :size="18" class="text-brand-600" /> {{ t('volume.tiersTitle') }}</h2>
            <p class="mt-1 text-xs text-slate-500">{{ t('volume.tiersHint') }}</p>
            <p v-if="tierState" class="mt-1 text-xs text-slate-500">
              <template v-if="tierState.isDefault">{{ t('volume.tiersDefault') }}</template>
              <template v-else-if="tierState.updatedAt">{{ t('volume.tiersUpdated', { date: formatDateTime(tierState.updatedAt) }) }}</template>
            </p>
          </div>

          <template v-if="canManageTiers">
            <ul class="grid gap-2 sm:grid-cols-2" data-testid="volume-tier-lines">
              <li v-for="(_, i) in tierDraft" :key="i" class="flex items-center gap-2">
                <input
                  v-model="tierDraft[i]"
                  type="text"
                  maxlength="20"
                  class="input"
                  :placeholder="t('volume.tierPlaceholder')"
                  :aria-label="`${t('volume.tiersTitle')} ${i + 1}`"
                  data-testid="volume-tier-input"
                />
                <button type="button" class="btn btn-secondary btn-sm shrink-0" :aria-label="t('volume.tierRemove')" :title="t('volume.tierRemove')" data-testid="volume-tier-remove" @click="removeTierLine(i)">
                  <Trash2 :size="14" />
                </button>
              </li>
            </ul>
            <button type="button" class="btn btn-secondary btn-sm" :disabled="tierDraft.length >= maxTiers" data-testid="volume-tier-add" @click="addTierLine()">
              <Plus :size="14" /> {{ t('volume.tierAdd') }}
            </button>
            <ul v-if="tierProblems.length" class="list-disc space-y-0.5 rounded-lg bg-rose-50 py-2 pl-8 pr-3 text-sm text-rose-700" data-testid="volume-tier-problems">
              <li v-for="(p, i) in tierProblems" :key="i">{{ problemText(p) }}</li>
            </ul>
            <template v-else>
              <div v-if="tiersDirty" class="space-y-1" data-testid="volume-tier-preview">
                <p class="text-xs font-semibold text-slate-600">{{ t('volume.tiersPreview') }}</p>
                <div class="flex flex-wrap gap-1.5">
                  <span v-for="x in draftTiers" :key="x.id" class="rounded-full bg-brand-50 px-2.5 py-0.5 text-xs font-semibold text-brand-800">{{ x.label }}</span>
                </div>
              </div>
              <p v-if="tierGapList.length" class="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900" data-testid="volume-tier-gaps">{{ t('volume.tiersGaps', { gaps: tierGapList.join(', ') }) }}</p>
            </template>
            <div class="flex flex-wrap gap-2">
              <LoadingButton class="btn btn-primary" :loading="saveTiersAction.pending" :disabled="!tiersDirty || !tierCheck.ok" data-testid="volume-tier-save" @click="saveTiersAction.run()">
                <Save :size="16" /> {{ t('volume.tiersSave') }}
              </LoadingButton>
              <button type="button" class="btn btn-secondary" :disabled="!tiersDirty || saveTiersAction.pending" data-testid="volume-tier-reset" @click="resetTierDraft()">
                <Undo2 :size="16" /> {{ t('volume.tiersReset') }}
              </button>
            </div>
          </template>
          <template v-else>
            <div class="flex flex-wrap gap-1.5" data-testid="volume-tier-list">
              <span v-for="x in tiers" :key="x.id" class="rounded-full bg-brand-50 px-2.5 py-0.5 text-xs font-semibold text-brand-800">{{ x.label }}</span>
            </div>
            <p class="text-xs text-slate-500" data-testid="volume-tier-readonly">{{ t('volume.tiersReadonly') }}</p>
          </template>
          <p class="text-xs text-slate-500">{{ t('volume.tiersBuckets') }}</p>
          <p v-if="tierNotice" class="rounded-lg px-3 py-2 text-sm" :class="tierNotice.kind === 'error' ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-800'" data-testid="volume-tier-notice">{{ tierNotice.text }}</p>
        </section>
      </div>

      <!-- Jobs -->
      <section v-if="jobs.length" class="card space-y-3 p-5" data-testid="volume-jobs">
        <div class="flex items-center justify-between gap-3">
          <h2 class="flex items-center gap-2 text-base font-bold text-slate-900"><Layers :size="18" class="text-brand-600" /> {{ t('volume.jobsTitle') }}</h2>
          <button type="button" class="btn btn-secondary btn-sm" data-testid="volume-jobs-refresh" @click="refreshJobs()"><RefreshCw :size="14" /> {{ t('volume.refresh') }}</button>
        </div>
        <p v-if="anyActive" class="text-xs text-slate-500">{{ t('volume.jobsBackground') }}</p>
        <ul class="divide-y divide-slate-100">
          <li v-for="j in jobs.slice(0, 8)" :key="j.id" class="space-y-1 py-3" :data-job-status="j.status" data-testid="volume-job">
            <div class="flex flex-wrap items-center gap-2 text-sm">
              <span class="rounded-full px-2 py-0.5 text-xs font-semibold" :class="statusClass[j.status]">{{ jobStatusLabel(j.status) }}</span>
              <span class="font-semibold text-slate-800">{{ j.fileName }}</span>
              <span class="text-xs text-slate-500">{{ j.wilayah }} · {{ formatBytes(j.fileSize) }} · {{ formatDateTime(j.createdAt) }}<template v-if="j.user && !j.mine"> · {{ j.user }}</template></span>
            </div>
            <div v-if="j.status === 'processing'" class="flex items-center gap-3">
              <div class="h-2 flex-1 overflow-hidden rounded-full bg-slate-100"><div class="h-full bg-sky-500 transition-all" :style="{ width: `${j.progress}%` }" /></div>
              <span class="text-xs text-slate-600">{{ j.progress }}% · {{ t('volume.rowsRead', { count: formatNumber(j.rowsRead) }) }}</span>
            </div>
            <p v-if="j.status === 'queued' && j.position" class="text-xs text-slate-500">{{ t('volume.queuePosition', { n: j.position }) }}</p>
            <p v-if="j.status === 'done' && j.summary && j.summary.counts" class="text-xs text-slate-600">
              {{ t('volume.jobDone', { rows: formatNumber(j.summary.counts.rows), periods: (j.summary.periods || []).map((p) => p.period).join(', ') }) }}
              <template v-if="j.summary.counts.invalid"> · {{ t('volume.jobInvalid', { count: formatNumber(j.summary.counts.invalid) }) }}</template>
              <template v-if="j.summary.counts.blank || j.summary.counts.duplicate || j.summary.counts.noDate">
                · {{ t('volume.jobSkipped', { blank: formatNumber(j.summary.counts.blank), duplicate: formatNumber(j.summary.counts.duplicate), noDate: formatNumber(j.summary.counts.noDate) }) }}
              </template>
              <template v-if="j.summary.replaced && j.summary.replaced.length"> · {{ t('volume.jobReplaced', { periods: j.summary.replaced.map((r) => r.period).join(', ') }) }}</template>
            </p>
            <p v-if="j.status === 'failed' && j.error" class="text-xs text-rose-700">{{ localizeMessage(j.error.message) }}</p>
          </li>
        </ul>
      </section>

      <!-- Filters -->
      <section class="card space-y-4 p-5" data-testid="volume-filters">
        <div class="grid gap-4 md:grid-cols-3">
          <div>
            <label class="label" for="volume-wilayah">{{ t('loaderScan.wilayah') }}</label>
            <div v-if="locked" class="input flex items-center gap-2 bg-sky-50 font-semibold text-sky-900" data-testid="volume-wilayah-locked">
              <Lock :size="14" class="shrink-0 text-brand-500" /><span class="truncate">{{ lockedName }}</span>
            </div>
            <select v-else id="volume-wilayah" v-model="wilayahId" class="input" data-testid="volume-wilayah">
              <option :value="null">{{ t('loaderScanHistory.allWilayah') }}</option>
              <option v-for="w in options.wilayah" :key="w.id" :value="w.id">{{ w.name }}</option>
            </select>
          </div>
          <div>
            <label class="label" for="volume-from">{{ t('volume.periodFrom') }}</label>
            <input id="volume-from" v-model="periodFrom" type="month" class="input" data-testid="volume-from" />
          </div>
          <div>
            <label class="label" for="volume-to">{{ t('volume.periodTo') }}</label>
            <input id="volume-to" v-model="periodTo" type="month" class="input" data-testid="volume-to" />
          </div>
        </div>
        <p v-if="rangeProblem" class="text-sm text-rose-700" data-testid="volume-range-problem">{{ t(rangeProblem) }}</p>
      </section>

      <!-- Monthly overview -->
      <section class="card overflow-hidden" data-testid="volume-snapshots">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-3">
          <h2 class="text-base font-bold text-slate-900">{{ t('volume.overviewTitle') }}</h2>
          <span class="text-xs text-slate-500">{{ t('volume.overviewHint') }}</span>
        </div>
        <p v-if="!snapshots.length" class="px-5 py-6 text-sm text-slate-500" data-testid="volume-snapshots-empty">{{ t('volume.noData') }}</p>
        <div v-else class="overflow-x-auto">
          <table class="min-w-full text-sm">
            <thead class="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th class="px-4 py-2">{{ t('volume.dims.period') }}</th>
                <th v-if="!wilayahId" class="px-4 py-2">{{ t('volume.dims.wilayah') }}</th>
                <th class="px-4 py-2">{{ t('volume.file') }}</th>
                <th v-for="k in bucketKeys" :key="k" class="whitespace-nowrap px-4 py-2 text-right" :data-bucket="k">{{ metricLabel(k) }}</th>
                <th class="px-4 py-2 text-right">{{ metricLabel('grand_total') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <tr v-for="s in snapshots" :key="s.id" data-testid="volume-snapshot-row">
                <td class="px-4 py-2 font-semibold text-slate-800">{{ s.period }}</td>
                <td v-if="!wilayahId" class="px-4 py-2">{{ s.wilayah }}</td>
                <td class="px-4 py-2 text-xs text-slate-600">
                  <span class="block max-w-[16rem] truncate" :title="s.fileName || ''">{{ s.fileName || '—' }}</span>
                  <span v-if="s.dateMin" class="text-slate-500">{{ formatDate(s.dateMin) }} – {{ formatDate(s.dateMax) }}</span>
                </td>
                <td
                  v-for="k in bucketKeys"
                  :key="k"
                  class="px-4 py-2 text-right tabular-nums"
                  :class="(k === 't_invalid' || k === 't_unmatched') && s.tiers[k] ? 'font-semibold text-rose-700' : ''"
                >
                  {{ formatNumber(s.tiers[k] || 0) }}
                </td>
                <td class="px-4 py-2 text-right font-semibold tabular-nums" :title="tierSum(s.tiers) === s.total ? '' : t('volume.totalMismatch')">{{ formatNumber(s.total) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Field / metric picker -->
      <section class="card space-y-4 p-5" data-testid="volume-picker">
        <div>
          <p class="label">{{ t('volume.presets') }}</p>
          <div class="flex flex-wrap gap-2" data-testid="volume-presets">
            <button
              v-for="p in options.presets"
              :key="p.key"
              type="button"
              class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold disabled:cursor-wait"
              :class="pendingKey === `preset:${p.key}` ? 'border-brand-500 bg-brand-600 text-white shadow-sm' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-60'"
              :disabled="busy"
              :aria-busy="pendingKey === `preset:${p.key}`"
              :data-preset="p.key"
              @click="applyPreset(p, p.key)"
            >
              <Loader2 v-if="pendingKey === `preset:${p.key}`" :size="12" class="animate-spin" />
              {{ t(`volume.builtinPresets.${p.key}` as MessageKey) }}
            </button>
            <span
              v-for="p in presets"
              :key="`saved-${p.id}`"
              class="inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-semibold"
              :class="pendingKey === `preset:saved-${p.id}` ? 'border-brand-500 bg-brand-600 text-white' : 'border-brand-200 bg-brand-50 text-brand-800'"
              data-testid="volume-saved-preset"
            >
              <Loader2 v-if="pendingKey === `preset:saved-${p.id}`" :size="12" class="animate-spin" />
              <button type="button" class="disabled:cursor-wait disabled:opacity-60" :disabled="busy" @click="applyPreset(p, `saved-${p.id}`)">{{ p.name }}<template v-if="p.shared && !p.mine"> · {{ p.owner }}</template></button>
              <button v-if="p.mine || authStore.isSuperAdmin" type="button" class="text-brand-500 hover:text-brand-800" :aria-label="t('volume.presetDelete')" @click="removePreset(p)"><X :size="12" /></button>
            </span>
          </div>
        </div>
        <div>
          <p class="label">{{ t('volume.groupBy', { max: MAX_GROUP_BY }) }}</p>
          <div class="flex flex-wrap gap-2" data-testid="volume-groupby">
            <label v-for="key in groupKeys" :key="key" class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs" :class="groupBy.includes(key) ? 'border-brand-400 bg-brand-50 text-brand-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="groupBy.includes(key)" :disabled="busy || (!groupBy.includes(key) && groupFull)" :data-field="key" @change="onToggleGroup(key)" />
              {{ dimLabel(key) }}
              <Loader2 v-if="pendingKey === `field:${key}`" :size="12" class="animate-spin text-brand-600" />
            </label>
          </div>
        </div>
        <div class="space-y-2">
          <p class="label">{{ t('volume.metricsLabel') }}</p>
          <div class="flex flex-wrap items-center gap-2" data-testid="volume-metrics-tiers">
            <span class="text-xs font-semibold text-slate-500">{{ t('volume.metricsTiers') }}:</span>
            <label class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold" :class="allTiersOn ? 'border-emerald-400 bg-emerald-50 text-emerald-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="allTiersOn" :disabled="busy" data-metric="tiers" @change="onToggleAllTiers()" />
              {{ t('volume.metricsAllTiers') }}
              <Loader2 v-if="pendingKey === 'metric:tiers'" :size="12" class="animate-spin text-emerald-700" />
            </label>
            <label v-for="k in tierMetrics" :key="k" class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs" :class="metrics.includes(k) ? 'border-emerald-400 bg-emerald-50 text-emerald-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="metrics.includes(k)" :disabled="busy" :data-metric="k" @change="onToggleMetric(k)" />
              {{ metricLabel(k) }}
              <Loader2 v-if="pendingKey === `metric:${k}`" :size="12" class="animate-spin text-emerald-700" />
            </label>
          </div>
          <div class="flex flex-wrap items-center gap-2" data-testid="volume-metrics">
            <span class="text-xs font-semibold text-slate-500">{{ t('volume.metricsOther') }}:</span>
            <label v-for="k in otherMetrics" :key="k" class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs" :class="metrics.includes(k) ? 'border-emerald-400 bg-emerald-50 text-emerald-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="metrics.includes(k)" :disabled="busy" :data-metric="k" @change="onToggleMetric(k)" />
              {{ metricLabel(k) }}
              <Loader2 v-if="pendingKey === `metric:${k}`" :size="12" class="animate-spin text-emerald-700" />
            </label>
          </div>
        </div>
        <div class="grid gap-4 md:grid-cols-3">
          <div>
            <label class="label" for="volume-filter-dim"><Filter :size="12" class="inline" /> {{ t('volume.filterField') }}</label>
            <select id="volume-filter-dim" v-model="filterDim" class="input" data-testid="volume-filter-dim">
              <option value="">{{ t('volume.filterChoose') }}</option>
              <option v-for="d in options.dimensions" :key="d.key" :value="d.key">{{ dimLabel(d.key) }}</option>
            </select>
          </div>
          <div v-if="filterDim" class="md:col-span-2">
            <label class="label" for="volume-filter-search">{{ t('volume.filterValues') }}</label>
            <input id="volume-filter-search" v-model="filterSearch" type="search" class="input" :placeholder="t('volume.filterSearch')" data-testid="volume-filter-search" />
            <div class="mt-2 flex max-h-40 flex-wrap gap-1.5 overflow-y-auto" data-testid="volume-filter-values">
              <p v-if="filterLoading" class="text-xs text-slate-500">{{ t('common.loading') }}</p>
              <button
                v-for="v in filterValues"
                :key="v.value"
                type="button"
                class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs disabled:cursor-wait"
                :class="[(filters[filterDim] || []).includes(v.value) ? 'border-brand-500 bg-brand-600 text-white' : 'border-slate-200 bg-white text-slate-700', busy && pendingKey !== `filter:${filterDim}:${v.value}` ? 'opacity-60' : '', pendingKey === `filter:${filterDim}:${v.value}` ? 'ring-2 ring-brand-300' : '']"
                :disabled="busy"
                @click="toggleFilterValue(filterDim, v.value)"
              >
                <Loader2 v-if="pendingKey === `filter:${filterDim}:${v.value}`" :size="12" class="animate-spin" />
                {{ v.value === '' ? t('volume.emptyValue') : v.value }} ({{ formatNumber(v.rows) }})
              </button>
            </div>
          </div>
        </div>
        <div v-if="activeFilters.length" class="flex flex-wrap gap-2" data-testid="volume-active-filters">
          <span v-for="[dim, vals] in activeFilters" :key="dim" class="inline-flex items-center gap-1 rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-700">
            {{ dimLabel(dim) }}: {{ vals.map((v) => (v === '' ? t('volume.emptyValue') : v)).join(', ') }}
            <Loader2 v-if="pendingKey === `filter:${dim}`" :size="12" class="animate-spin" />
            <button type="button" class="disabled:cursor-wait disabled:opacity-50" :disabled="busy" :aria-label="t('volume.filterClear')" @click="clearFilter(dim)"><X :size="12" /></button>
          </span>
        </div>
        <div class="flex flex-wrap items-end gap-3 border-t border-slate-100 pt-4">
          <div class="min-w-[12rem] flex-1">
            <label class="label" for="volume-preset-name">{{ t('volume.presetName') }}</label>
            <input id="volume-preset-name" v-model="presetName" type="text" maxlength="80" class="input" data-testid="volume-preset-name" />
          </div>
          <label class="flex items-center gap-2 pb-2 text-sm text-slate-700">
            <input v-model="presetShared" type="checkbox" class="h-4 w-4 rounded border-slate-300" /> {{ t('volume.presetShared') }}
          </label>
          <LoadingButton class="btn btn-secondary" :loading="savePresetAction.pending" :disabled="!presetName.trim()" data-testid="volume-preset-save" @click="savePresetAction.run()">
            <Save :size="16" /> {{ t('volume.presetSave') }}
          </LoadingButton>
        </div>
        <p v-if="presetNotice" class="rounded-lg px-3 py-2 text-sm" :class="presetNotice.kind === 'error' ? 'bg-rose-50 text-rose-700' : 'bg-emerald-50 text-emerald-800'" data-testid="volume-preset-notice">{{ presetNotice.text }}</p>
      </section>

      <!-- Charts -->
      <section class="card overflow-hidden" data-testid="volume-charts">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-3">
          <div>
            <h2 class="text-base font-bold text-slate-900">{{ t('volume.chartsTitle') }}</h2>
            <p class="text-xs text-slate-500">{{ t('volume.chartsHint') }}</p>
          </div>
          <div class="flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1" role="tablist" data-testid="volume-chart-tabs">
            <button
              v-for="k in chartKinds"
              :key="k"
              type="button"
              role="tab"
              :aria-selected="chartTab === k"
              class="inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold"
              :class="chartTab === k ? 'bg-white text-brand-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'"
              :data-chart-tab="k"
              @click="chartTab = k"
            >
              <component :is="chartIcons[k]" :size="14" /> {{ t(`volume.chartTabs.${k}` as MessageKey) }}
            </button>
          </div>
        </div>
        <div class="relative min-h-[14rem] p-5" :aria-busy="loadingChart">
          <div v-if="loadingChart" class="absolute inset-0 z-20 flex items-start justify-center bg-white/50 pt-16" role="status" aria-live="polite" data-testid="volume-chart-loading">
            <span class="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-semibold text-brand-800 shadow-md ring-1 ring-brand-200">
              <Loader2 :size="16" class="animate-spin text-brand-600" /> {{ t('volume.loadingCalc') }}
            </span>
          </div>
          <div class="space-y-3 transition-opacity" :class="loadingChart ? 'pointer-events-none opacity-40' : ''">
          <p v-if="chartError" class="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="volume-chart-error">{{ chartError }}</p>
          <p v-if="currentSvg" class="text-sm font-semibold text-slate-800" data-testid="volume-chart-title">{{ chartTitles[chartTab] }}</p>
          <p v-if="!currentSvg && !(loadingChart && !chartData)" class="rounded-lg bg-slate-50 px-3 py-6 text-center text-sm text-slate-500" data-testid="volume-chart-empty">{{ t('volume.chartEmpty') }}</p>
          <div v-else ref="chartBox" class="chart-box relative" :data-chart="chartTab" data-testid="volume-chart" @mousemove="onChartMove" @mouseleave="tip = null">
            <!-- eslint-disable-next-line vue/no-v-html -- SVG built from escaped aggregated numbers / labels (lib/volumeChart.ts) -->
            <div v-html="currentSvg" />
            <div
              v-if="tip"
              class="pointer-events-none absolute z-10 max-w-xs -translate-x-1/2 -translate-y-full whitespace-pre rounded-md bg-slate-900 px-2 py-1 text-xs text-white shadow-lg"
              :style="{ left: `${tip.x}px`, top: `${tip.y - 10}px` }"
              data-testid="volume-chart-tip"
            >
              {{ tip.text }}
            </div>
          </div>
          <p v-if="chartTab === 'bar' && chartData && chartData.byCategory && chartData.byCategory.other" class="text-xs text-slate-500">
            {{ t('volume.chartBarTop', { count: formatNumber(chartData.byCategory.groups), other: t('volume.chartOther') }) }}
          </p>
          <p v-if="chartFolded" class="text-xs text-slate-500" data-testid="volume-chart-folded">{{ t('volume.chartFoldNote') }}</p>
          <details v-if="currentSvg && chartTable.rows.length" class="text-sm">
            <summary class="cursor-pointer text-xs font-semibold text-slate-600">{{ t('volume.chartTable') }}</summary>
            <div class="mt-2 overflow-x-auto">
              <table class="min-w-full text-xs">
                <thead class="bg-slate-50 text-left font-semibold text-slate-500">
                  <tr>
                    <th class="px-3 py-1.5">{{ chartTable.head }}</th>
                    <th v-for="s in series" :key="s.key" class="whitespace-nowrap px-3 py-1.5 text-right">{{ s.label }}</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100">
                  <tr v-for="(r, i) in chartTable.rows" :key="i">
                    <td class="px-3 py-1.5 text-slate-800">{{ r.name }}</td>
                    <td v-for="(v, j) in r.values" :key="j" class="px-3 py-1.5 text-right tabular-nums">{{ formatNumber(v) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
          </div>
        </div>
      </section>

      <!-- Pivot result -->
      <section class="card overflow-hidden" data-testid="volume-pivot">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-3">
          <div>
            <h2 class="text-base font-bold text-slate-900">{{ t('volume.pivotTitle') }}</h2>
            <p class="text-xs text-slate-500">{{ t('volume.pivotHint') }}</p>
          </div>
          <div v-if="canExport" class="flex flex-wrap items-center gap-2">
            <label class="mr-1 flex items-center gap-2 text-sm text-slate-700" :title="t('volume.exportChartsNote')">
              <input v-model="includeCharts" type="checkbox" class="h-4 w-4 rounded border-slate-300" data-testid="volume-export-charts" /> {{ t('volume.exportWithCharts') }}
            </label>
            <LoadingButton
              class="btn btn-secondary"
              :loading="exportAction.pending"
              :loading-text="preparingCharts ? t('volume.exportPreparing') : undefined"
              :disabled="busy || !!rangeProblem || !result"
              data-testid="volume-export-xlsx"
              @click="exportAction.run('xlsx')"
            >
              <Download :size="16" /> {{ t('volume.exportXlsx') }}
            </LoadingButton>
            <LoadingButton class="btn btn-secondary" :loading="exportAction.pending" :disabled="busy || !!rangeProblem || !result" data-testid="volume-export-pdf" @click="exportAction.run('pdf')">
              <Download :size="16" /> {{ t('volume.exportPdf') }}
            </LoadingButton>
            <LoadingButton class="btn btn-secondary" :loading="exportAction.pending" :disabled="busy || !!rangeProblem || !result" data-testid="volume-export-csv" @click="exportAction.run('csv')">
              <Download :size="16" /> {{ t('volume.exportCsv') }}
            </LoadingButton>
          </div>
        </div>
        <p v-if="canExport" class="px-5 pt-3 text-xs text-slate-500">{{ t('volume.exportChartsNote') }}</p>
        <p v-if="exportNotice" class="mx-5 mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="volume-export-notice">{{ exportNotice }}</p>
        <p v-if="pivotError" class="mx-5 mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="volume-pivot-error">{{ pivotError }}</p>
        <div class="relative min-h-[10rem]" :aria-busy="loadingPivot">
          <div v-if="loadingPivot" class="absolute inset-0 z-20 flex items-start justify-center bg-white/50 pt-12" role="status" aria-live="polite" data-testid="volume-pivot-loading">
            <span class="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-semibold text-brand-800 shadow-md ring-1 ring-brand-200">
              <Loader2 :size="16" class="animate-spin text-brand-600" /> {{ t('volume.loadingCalc') }}
            </span>
          </div>
          <div class="overflow-x-auto transition-opacity" :class="loadingPivot ? 'pointer-events-none opacity-40' : ''">
            <table class="min-w-full text-sm">
              <thead class="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th v-for="c in columns" :key="c" class="cursor-pointer select-none whitespace-nowrap px-4 py-2" :class="metricOrder.includes(c) ? 'text-right' : ''" :data-col="c" @click="setSort(c)">
                    {{ fieldLabel(c) }}<template v-if="sort === c"> {{ dir === 'asc' ? '↑' : '↓' }}</template>
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-if="result && !result.total && groupBy.length" data-testid="volume-pivot-empty">
                  <td :colspan="columns.length" class="px-4 py-6 text-center text-slate-500">{{ t('volume.noData') }}</td>
                </tr>
                <tr v-for="(r, i) in result ? result.rows : []" :key="i" data-testid="volume-pivot-row">
                  <td v-for="c in columns" :key="c" class="px-4 py-2" :class="metricOrder.includes(c) ? 'text-right tabular-nums' : 'text-slate-800'">{{ formatCell(c, r[c]) }}</td>
                </tr>
              </tbody>
              <tfoot v-if="result && groupBy.length && result.total" class="bg-slate-50 font-semibold">
                <tr data-testid="volume-pivot-total">
                  <td v-for="(c, i) in columns" :key="c" class="px-4 py-2" :class="metricOrder.includes(c) ? 'text-right tabular-nums' : ''">
                    <template v-if="metricOrder.includes(c)">{{ formatMetric(c, result.totals[c]) }}</template>
                    <template v-else-if="i === 0">{{ t('volume.totalRow') }}</template>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
        <div v-if="result && groupBy.length && result.total > result.pageSize" class="flex items-center justify-between gap-3 border-t border-slate-100 px-5 py-3 text-sm">
          <span class="text-slate-500">{{ t('volume.pageInfo', { page, pages, total: formatNumber(result.total) }) }}</span>
          <div class="flex gap-2">
            <button type="button" class="btn btn-secondary btn-sm" :disabled="busy || page <= 1" data-testid="volume-page-prev" @click="page--">{{ t('common.prev') }}</button>
            <button type="button" class="btn btn-secondary btn-sm" :disabled="busy || page >= pages" data-testid="volume-page-next" @click="page++">{{ t('common.next') }}</button>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.chart-box :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
}
.chart-box :deep([data-tip]) {
  cursor: default;
}
</style>
