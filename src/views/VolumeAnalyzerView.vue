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
  AlertCircle,
  BarChart3,
  Calculator,
  CalendarRange,
  CheckCircle2,
  Loader2,
  Download,
  Filter,
  Layers,
  Lock,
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
import FileSourceZone from '../components/upload/FileSourceZone.vue'
import type { PickedFile } from '../lib/dataWarriorSource'
import { useAsyncAction } from '../composables/useAsyncAction'
import { authStore } from '../stores/auth'
import { formatDate, formatDateTime, formatNumber, locale, t, type MessageKey } from '../i18n'
import { apiErrorMessage, localizeMessage } from '../i18n/systemMessages'
import {
  addMonths,
  expandMetrics,
  formatBytes,
  jobActive,
  monthName,
  orderGroupBy,
  periodOf,
  periodRangeProblem,
  tierBucketKeys,
  tierGaps,
  tierSum,
  toggleGroupBy,
  toggleMetric,
  uploadProblem,
  validateTiers,
  treeGrouped,
  chartMatrix,
  exportChartList,
  variantFor,
  isAdditive,
  CHART_TYPES,
  DEFAULT_CHARTS,
  MAX_GROUP_BY,
  type ChartMetric,
  type ChartType,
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
  uploadLpbFromDataWarrior,
  type ChartData,
  type ChartImage,
  type ExportFormat,
  type PivotEntry,
  type PivotResult,
  type TierState,
  type VolumeJob,
  type VolumeOptions,
  type VolumePreset,
  type SnapshotSort,
  type VolumeSnapshot,
} from '../lib/volumeApi'
import {
  barChartSvg,
  categoryBars,
  chartSeries,
  comboChartSvg,
  foldSmall,
  hbarChartSvg,
  lineChartSvg,
  measureSeries,
  multiLineChartSvg,
  shareSeries,
  BAR_COLORS,
  CATEGORICAL,
  OTHER_COLOR,
  type Bar,
  periodBars,
  pieChartSvg,
  stackedBarChartSvg,
  tierBars,
  seriesValue,
  svgSize,
  TIER_RAMP,
  type ChartLabels,
  type ChartSeries,
  type Row,
} from '../lib/volumeChart'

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
const fieldLabel = (key: string): string => (key === 'period_name' ? t('volume.monthName') : metricOrder.value.includes(key) ? metricLabel(key) : dimLabel(key))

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
/** Charts shown (draft, like the fields / metrics; a preset fills it). Default: the monthly trend only. */
const charts = ref<ChartType[]>([...DEFAULT_CHARTS])
const sort = ref('')
const dir = ref<'asc' | 'desc' | ''>('')
const page = ref(1)
const pageSize = 50
const rangeProblem = computed(() => periodRangeProblem(periodFrom.value, periodTo.value))

// ---------------------------------------------------------------------------
// Gate: nothing is calculated until a wilayah + month range is chosen in the
// start panel and "Tampilkan Analisis" is pressed (the page then shows the
// breakdown, pivot, picker and charts for that choice). The last choice is
// pre-filled (this tab only), never loaded automatically.
// ---------------------------------------------------------------------------

const GATE_KEY = 'axcore.volume.gate'
const started = ref(false)
/**
 * The first Terapkan & Hitung after the gate: until then nothing metric-based is
 * calculated (no pivot, chart or export) — the page waits for the metrics.
 */
const hasApplied = ref(false)
/** Terapkan pressed without a metric: the validation message under the apply bar. */
const metricsMissing = ref(false)
/** '' = not chosen yet, 'all' = every wilayah, else a wilayah id. */
const gateWilayah = ref('')
const gateFrom = ref(addMonths(thisMonth, -2))
const gateTo = ref(thisMonth)
type GateProblem = 'volume.gateWilayahRequired' | NonNullable<ReturnType<typeof periodRangeProblem>>
const gateProblem = computed<GateProblem | null>(() => {
  if (!locked.value && !gateWilayah.value) return 'volume.gateWilayahRequired'
  return periodRangeProblem(gateFrom.value, gateTo.value)
})
function readGate(): void {
  try {
    const g = JSON.parse(sessionStorage.getItem(GATE_KEY) || 'null') as { w?: string; from?: string; to?: string } | null
    if (!g) return
    if (g.w === 'all' || options.value?.wilayah.some((w) => String(w.id) === g.w)) gateWilayah.value = g.w || ''
    if (g.from && g.to && !periodRangeProblem(g.from, g.to)) {
      gateFrom.value = g.from
      gateTo.value = g.to
    }
  } catch {
    /* no saved choice */
  }
}
/**
 * Tampilkan Analisis: the gate choice becomes the scope of a FRESH draft (no
 * metric, Periode, charts = Tren bulanan only — nothing left over) and the page
 * waits for the metrics + Terapkan & Hitung. Only the stored monthly breakdown
 * is read; no pivot / chart is calculated here.
 */
async function startAnalysis(): Promise<void> {
  if (gateProblem.value || !options.value || scopeMissing.value) return
  wilayahId.value = locked.value ? options.value.scope.wilayahId || null : gateWilayah.value === 'all' ? null : Number(gateWilayah.value)
  periodFrom.value = gateFrom.value
  periodTo.value = gateTo.value
  try {
    sessionStorage.setItem(GATE_KEY, JSON.stringify({ w: gateWilayah.value, from: gateFrom.value, to: gateTo.value }))
  } catch {
    /* storage off */
  }
  groupBy.value = ['period']
  metrics.value = []
  filters.value = {}
  charts.value = [...DEFAULT_CHARTS]
  draftPreset.value = null
  chartMetricPick.value = null
  metricsMissing.value = false
  hasApplied.value = false
  result.value = null
  chartData.value = null
  applied.value = snapshotDraft()
  started.value = true
  page.value = 1
  snapPage.value = 1
  await loadSnapshots()
}

// ---------------------------------------------------------------------------
// Draft vs applied: the controls above (wilayah, period, preset, fields,
// metrics incl. KG tiers, filters) only edit a DRAFT. Nothing is requested
// until "Terapkan & Hitung"; the pivot, the charts, the monthly overview and
// the exports always use the APPLIED configuration (what is on screen).
// Sort and paging act on the applied result directly. Exceptions that reload
// the applied configuration by themselves: the first load of the page, a
// finished upload job and a saved tier set (its own Simpan button).
// ---------------------------------------------------------------------------

interface AnalysisConfig {
  periodFrom: string
  periodTo: string
  wilayahId: number | null
  groupBy: string[]
  metrics: string[]
  filters: Record<string, string[]>
  charts: ChartType[]
}
const snapshotDraft = (): AnalysisConfig => ({
  periodFrom: periodFrom.value,
  periodTo: periodTo.value,
  wilayahId: wilayahId.value,
  groupBy: orderGroupBy([...groupBy.value]),
  metrics: [...metrics.value],
  filters: Object.fromEntries(Object.entries(filters.value).map(([k, v]) => [k, [...v]])),
  charts: CHART_TYPES.filter((c) => charts.value.includes(c)),
})
const applied = ref<AnalysisConfig>(snapshotDraft())
/** Same config? (filter values compared as sets, keys order-free). */
function sameConfig(a: AnalysisConfig, b: AnalysisConfig): boolean {
  const norm = (c: AnalysisConfig): string =>
    JSON.stringify([
      c.periodFrom,
      c.periodTo,
      c.wilayahId,
      c.groupBy,
      c.metrics,
      Object.keys(c.filters)
        .filter((k) => c.filters[k].length)
        .sort()
        .map((k) => [k, [...c.filters[k]].sort()]),
      CHART_TYPES.filter((x) => c.charts.includes(x)),
    ])
  return norm(a) === norm(b)
}
const draftDirty = computed(() => !sameConfig(snapshotDraft(), applied.value))
// No metric is not a disabled button: pressing it explains what is missing (metricsMissing).
const canApply = computed(() => Boolean(options.value) && !scopeMissing.value && !rangeProblem.value)
/**
 * Terapkan is blocked while the SAME config is still calculating (no double
 * request) and during a tier save. A changed draft may be applied while an
 * older calculation runs: the new one supersedes it (stale answers ignored).
 */
const applyEnabled = computed(() => canApply.value && !saveTiersAction.pending && !(busy.value && !draftDirty.value))
const applyLoading = computed(() => busy.value && !draftDirty.value)

const query = computed<PivotQuery>(() => ({
  periodFrom: applied.value.periodFrom,
  periodTo: applied.value.periodTo,
  wilayahId: applied.value.wilayahId,
  groupBy: applied.value.groupBy,
  metrics: applied.value.metrics,
  filters: applied.value.filters,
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
  if (!appliedRunnable()) return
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
/** Columns of the result on screen (applied config, not the draft). */
/**
 * Group tree on screen (≥ 2 fields): the server lays the page out
 * (server/volume/tree.js — the same builder as the exports); field 1 … N-1 are
 * group rows (value once + subtotals), the last field is the one field column.
 */
const appliedTree = computed(() => treeGrouped(applied.value.groupBy))
const columns = computed(() => [
  ...(appliedTree.value ? applied.value.groupBy.slice(-1) : applied.value.groupBy).flatMap((k) => (k === 'period' ? ['period', 'period_name'] : [k])),
  ...applied.value.metrics,
])
const pivotEntries = computed<PivotEntry[]>(() => result.value?.entries || [])
/** Group row shading by level (top group darkest; same order as the .xlsx fills). */
const GROUP_ROW_CLASS = ['bg-brand-100/70', 'bg-brand-50', 'bg-slate-50']
/** Text of a group row: its value ("2026-11 (November)" for Periode); a repeated parent says "(lanjutan)". */
function groupLabel(e: Extract<PivotEntry, { type: 'group' }>): string {
  const v = String(e.value ?? '')
  const text = e.dim === 'period' && v ? `${v} (${monthName(v, locale.value, 'month')})` : formatField(e.dim, v)
  return e.continued ? `${text} ${t('volume.pivotContinued')}` : text
}
/** Order numbers of the chosen "Kelompokkan per" chips (the hierarchy of the table + export). */
const draftGroupOrder = computed(() => orderGroupBy(groupBy.value))
const draftTree = computed(() => treeGrouped(draftGroupOrder.value))
const appliedRunnable = (): boolean => started.value && hasApplied.value && Boolean(options.value) && !scopeMissing.value && !periodRangeProblem(applied.value.periodFrom, applied.value.periodTo) && applied.value.metrics.length > 0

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
/** A pivot cell; "Nama Bulan" (period_name) is derived from the row's period. */
const cellOf = (key: string, r: Record<string, unknown>): string => (key === 'period_name' ? monthName(String(r.period || ''), locale.value, 'month') : formatCell(key, r[key]))
/** Pivot header: the whole hierarchy ("Wilayah / Periode") over the one field column of a tree. */
const headerLabel = (key: string): string => (appliedTree.value && key === columns.value[0] ? applied.value.groupBy.map(dimLabel).join(' / ') : fieldLabel(key))

function setSort(col: string): void {
  if (busy.value) return
  const key = col === 'period_name' ? 'period' : col // the month name sorts like its period
  markPending(`sort:${key}`)
  if (sort.value === key) dir.value = dir.value === 'asc' ? 'desc' : 'asc'
  else {
    sort.value = key
    dir.value = metricOrder.value.includes(key) ? 'desc' : 'asc'
  }
  page.value = 1
  void loadPivot()
}
/** Paging of the applied result. */
function goPage(n: number): void {
  if (busy.value || n < 1 || n > pages.value) return
  page.value = n
  void loadPivot()
}
function onToggleGroup(key: string): void {
  draftPreset.value = null
  groupBy.value = toggleGroupBy(groupBy.value, key)
}
/** Show / hide a chart type in the draft (a hand change: the preset becomes "Kustom"). */
function onToggleChart(type: ChartType): void {
  draftPreset.value = null
  charts.value = charts.value.includes(type) ? charts.value.filter((c) => c !== type) : CHART_TYPES.filter((c) => c === type || charts.value.includes(c))
}
/** Draft matrix: which chart chips are possible for the draft selection (and why not). */
const draftMatrix = computed(() => chartMatrix(snapshotDraft()))
function onToggleMetric(key: string): void {
  draftPreset.value = null
  metrics.value = toggleMetric(metrics.value, key, metricOrder.value)
}
const allTiersOn = computed(() => tierMetrics.value.every((k) => metrics.value.includes(k)))
function onToggleAllTiers(): void {
  draftPreset.value = null
  const rest = metrics.value.filter((k) => !tierMetrics.value.includes(k))
  const next = allTiersOn.value ? rest : [...rest, ...tierMetrics.value]
  metrics.value = metricOrder.value.filter((k) => (next.length ? next : ['grand_total']).includes(k))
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
  draftPreset.value = null
  const cur = filters.value[dim] || []
  const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value]
  const copy = { ...filters.value }
  if (next.length) copy[dim] = next
  else delete copy[dim]
  filters.value = copy
}
function clearFilter(dim: string): void {
  draftPreset.value = null
  const copy = { ...filters.value }
  delete copy[dim]
  filters.value = copy
}
const activeFilters = computed(() => Object.entries(filters.value).filter(([, v]) => v.length))

/** Terapkan & Hitung: the draft becomes the applied config; pivot + charts (+ overview when the wilayah changed) in one go. */
async function applyDraft(): Promise<void> {
  if (!applyEnabled.value) return
  if (!metrics.value.length) {
    metricsMissing.value = true
    return
  }
  metricsMissing.value = false
  const a = applied.value
  const next = snapshotDraft()
  // Only the shown charts changed: the data on screen already has them — nothing to recalculate.
  if (hasApplied.value && sameConfig({ ...next, charts: a.charts }, a)) {
    applied.value = next
    return
  }
  // Other fields / metrics: the chart metric follows the new selection (no leftover pick).
  if (JSON.stringify([a.groupBy, a.metrics]) !== JSON.stringify([next.groupBy, next.metrics])) chartMetricPick.value = null
  markPending('apply')
  const scopeChanged = a.wilayahId !== wilayahId.value || a.periodFrom !== periodFrom.value || a.periodTo !== periodTo.value
  applied.value = snapshotDraft()
  hasApplied.value = true
  page.value = 1
  if (sort.value && !columns.value.includes(sort.value)) {
    sort.value = ''
    dir.value = ''
  }
  if (scopeChanged) snapPage.value = 1
  await Promise.all([loadPivot(), loadChart(), scopeChanged ? loadSnapshots() : Promise.resolve()])
}
/** Batalkan perubahan: the draft goes back to the applied config (no request). */
function discardDraft(): void {
  const a = applied.value
  periodFrom.value = a.periodFrom
  periodTo.value = a.periodTo
  wilayahId.value = a.wilayahId
  groupBy.value = [...a.groupBy]
  metrics.value = [...a.metrics]
  filters.value = Object.fromEntries(Object.entries(a.filters).map(([k, v]) => [k, [...v]]))
  charts.value = [...a.charts]
  draftPreset.value = null
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

const presets = ref<VolumePreset[]>([])
const presetName = ref('')
const presetShared = ref(false)
const presetNotice = ref<{ kind: 'error' | 'success'; text: string } | null>(null)
/** The preset chosen into the draft (highlighted until a field / metric / filter is changed by hand). */
const draftPreset = ref<string | null>(null)
/** Copies a preset into the DRAFT only (applied with Terapkan & Hitung). */
function applyPreset(p: { groupBy: string[]; metrics: string[]; filters?: Record<string, string[]>; charts?: ChartType[] }, key: string): void {
  draftPreset.value = key
  // Everything is replaced (no leftover fields / metrics / charts of the previous choice).
  charts.value = p.charts ? CHART_TYPES.filter((c) => (p.charts as ChartType[]).includes(c)) : [...DEFAULT_CHARTS]
  groupBy.value = p.groupBy.filter((k) => groupKeys.value.includes(k)).slice(0, MAX_GROUP_BY)
  const wanted = expandMetrics(p.metrics, tiers.value)
  const known = metricOrder.value.filter((k) => wanted.includes(k))
  metrics.value = known.length ? known : [...(options.value?.defaultMetrics || [])]
  filters.value = p.filters ? { ...p.filters } : {}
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
    const p = await savePreset({ name: presetName.value, groupBy: groupBy.value, metrics: metrics.value, filters: filters.value, charts: charts.value, shared: presetShared.value })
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
  const appliedHadAll = tierBucketKeys(before).every((k) => applied.value.metrics.includes(k))
  try {
    const saved = await saveTiers(draftLines.value)
    tierNotice.value = { kind: 'success', text: t('volume.tiersSaved', { tiers: saved.map((x) => x.label).join(', ') }) }
    // Options (new metric catalog) and the monthly breakdown are swapped in together,
    // so the table never shows the new tier columns over the old numbers.
    const [opts, snaps] = await Promise.all([getVolumeOptions(), started.value ? getSnapshots(snapQuery()).catch(() => null) : Promise.resolve(null)])
    options.value = opts
    if (snaps) setSnapPage(snaps)
    await loadTierState()
    // Keep the selection (draft and applied alike): every tier when every tier
    // was chosen, else the tiers that still exist.
    const remap = (list: string[], all: boolean): string[] => {
      const keep = list.filter((k) => metricOrder.value.includes(k))
      const next = all ? [...keep, ...tierMetrics.value] : keep
      const out = metricOrder.value.filter((k) => next.includes(k))
      return out.length || !list.length ? out : [...opts.defaultMetrics] // no metric chosen yet stays empty
    }
    metrics.value = remap(metrics.value, hadAll)
    applied.value = { ...applied.value, metrics: remap(applied.value.metrics, appliedHadAll) }
    if (!columns.value.includes(sort.value)) sort.value = ''
    resetTierDraft()
    // The saved tiers change every number on screen: recalculate the applied config.
    await Promise.all([loadPivot(), loadChart()])
  } catch (err) {
    tierNotice.value = { kind: 'error', text: apiErrorMessage(err, 'volume.tiersFailed') }
  }
})

// ---------------------------------------------------------------------------
// Charts (aggregated chart data → SVG; rasterized for the export)
// ---------------------------------------------------------------------------

// What is drawn follows the APPLIED preset / fields / metrics / chosen charts
// (chartMatrix): tier charts only while a tier column is chosen (else the
// tier mix is not available and every chart uses the chosen measures), the
// many-valued fields as Top-N, every wilayah + Periode → comparing + per wilayah.
const matrix = computed(() => chartMatrix(applied.value))
/** The metric picked in "Metrik diagram"; while it is not in the applied matrix, its first one (the tiers when chosen). */
const chartMetricPick = ref<ChartMetric | null>(null)
const chartMetric = computed<ChartMetric>({
  get: () => (chartMetricPick.value && matrix.value.metrics.includes(chartMetricPick.value) ? chartMetricPick.value : matrix.value.metrics[0]),
  set: (m) => (chartMetricPick.value = m),
})
/** Comparing wilayah: the values, or each month's % share (not for an average). */
const compareShare = ref(false)
const chartData = ref<ChartData | null>(null)
const chartError = ref('')
const loadingChart = ref(false)
let chartSeq = 0
async function loadChart(): Promise<void> {
  if (!appliedRunnable()) return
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
/** Name of a chart metric ("Tier berat (KG)", "Jumlah resi", …). */
const chartMetricLabel = (m: ChartMetric): string => (m === 'tiers' ? t('volume.chartMetricTiers') : metricLabel(m))
/** Series of a chart metric: the tier series, or the one measure. */
const seriesFor = (m: ChartMetric): ChartSeries[] => (m === 'tiers' ? series.value : [measureSeries(m, metricLabel(m))])
const activeSeries = computed(() => seriesFor(chartMetric.value))
/** Value format of a chart metric (counts / decimals). */
const fmtFor = (m: ChartMetric): ((n: number) => string) => (m !== 'tiers' && metricKind(m) === 'dec' ? (n: number) => formatNumber(n, { maximumFractionDigits: 2 }) : fmtCount)
const chartFolded = computed(() => (chartData.value ? chartData.value.tiers.length > TIER_RAMP.length : false))
const chartHasData = computed(() => Boolean(chartData.value && Number(chartData.value.totals.grand_total) > 0))
const fmtCount = (n: number): string => formatNumber(n, { maximumFractionDigits: 1 })
const fmtPct = (n: number): string => `${formatNumber(n, { maximumFractionDigits: 1 })}%`

const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0)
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
/** Categories for a metric: an average has no "Lainnya" (it cannot be derived from the rest). */
function categoriesFor(m: ChartMetric): { names: string[]; rows: Row[]; otherLast: boolean } {
  const c = chartData.value?.byCategory
  const withOther = Boolean(c?.other) && isAdditive(m)
  const n = barCategories.value.names.length - (c?.other && !withOther ? 1 : 0)
  return { names: barCategories.value.names.slice(0, n), rows: barCategories.value.rows.slice(0, n), otherLast: withOther }
}
const periodsOf = (d: ChartData): string[] => d.byPeriod.map((r) => String(r.period))
const periodAxis = (periods: string[]): string[] => periods.map((p) => monthName(p, locale.value, 'short') || p)
const periodTips = (periods: string[]): string[] => periods.map((p) => (monthName(p, locale.value) ? `${monthName(p, locale.value)} (${p})` : p))
const valueOf = (r: Row, ser: ChartSeries[]): number => ser.reduce((a, s) => a + seriesValue(r, s), 0)

/** One chart on the page / in the export: its SVG and the accessible data table (same numbers). */
interface ChartBlock {
  id: string
  type: ChartType
  metric: ChartMetric
  title: string
  svg: string
  table: { head: string[]; rows: string[][] }
  note?: string
}
const chartTypeLabel = (type: ChartType): string => t(`volume.chartTypes.${type}` as MessageKey)

/** A collective chart (every wilayah in scope) of a type for a metric, or null (no data for it). */
function buildBlock(type: ChartType, m: ChartMetric): ChartBlock | null {
  const d = chartData.value
  if (!d || !chartHasData.value) return null
  const ser = seriesFor(m)
  if (!ser.length) return null
  const fmt = fmtFor(m)
  const periods = periodsOf(d)
  const ml = chartMetricLabel(m)
  const id = `${type}:${m}`
  const fmtRow = (vals: number[], f: (n: number) => string = fmt): string[] => vals.map((v) => f(v))
  if (type === 'trend') {
    const title = m === 'tiers' ? t('volume.chartLineTitle') : t('volume.chartMeasureLineTitle', { metric: ml })
    const svg = lineChartSvg({ title, periods, periodLabels: periodAxis(periods), periodTips: periodTips(periods), rows: d.byPeriod, series: ser, fmt, showTotal: isAdditive(m), anchorLabel: t('volume.chartAnchorMean') })
    return { id, type, metric: m, title, svg, table: { head: [dimLabel('period'), ...ser.map((s) => s.label)], rows: d.byPeriod.map((r, i) => [`${periods[i]} · ${monthName(periods[i], locale.value, 'month')}`, ...fmtRow(ser.map((s) => seriesValue(r, s)))]) } }
  }
  if (type === 'compare') {
    const names = wilayahNames.value
    if (!names.length) return null
    // Colour follows the wilayah (name order), the 9th and beyond fold into "Lainnya".
    const keep = names.length > CATEGORICAL.length ? names.slice(0, CATEGORICAL.length - 1) : names
    const rest = names.slice(keep.length)
    const valuesOf = (list: string[]): number[] =>
      periods.map((p) => list.reduce((a, w) => a + num((wilayahRows.value.get(w) || []).find((r) => String(r.period) === p)?.[m]), 0))
    const lines: Array<{ label: string; color: string; values: number[] }> = keep.map((w, i) => ({ label: w || t('volume.emptyValue'), color: CATEGORICAL[i], values: valuesOf([w]) }))
    if (rest.length && isAdditive(m)) lines.push({ label: t('volume.chartOther'), color: OTHER_COLOR, values: valuesOf(rest) })
    const share = compareShare.value && isAdditive(m)
    const title = t(share ? 'volume.chartCompareShareTitle' : 'volume.chartCompareTitle', { metric: ml })
    const svg = multiLineChartSvg({ title, labels: periodAxis(periods), tips: periodTips(periods), series: lines, fmt, share, pct: fmtPct })
    return { id, type, metric: m, title, svg, table: { head: [dimLabel('period'), ...lines.map((l) => l.label)], rows: periods.map((p, j) => [`${p} · ${monthName(p, locale.value, 'month')}`, ...lines.map((l) => fmt(l.values[j]))]) }, note: rest.length && !isAdditive(m) ? t('volume.chartCompareFolded', { count: rest.length }) : undefined }
  }
  if (type === 'bar') {
    let bars: Bar[]
    if (barDim.value) {
      const c = categoriesFor(m)
      bars = categoryBars({ names: c.names, rows: c.rows, series: ser, otherLast: c.otherLast, fmt, totalLabel: m === 'tiers' ? metricLabel('grand_total') : ml })
    } else if (m === 'tiers') bars = tierBars({ totals: d.totals, series: ser, fmt, pct: fmtPct })
    else bars = periodBars({ labels: periodAxis(periods), tips: periodTips(periods), rows: d.byPeriod, series: ser[0], fmt })
    if (!bars.length) return null
    const title = m === 'tiers' ? (barDim.value ? t('volume.chartBarTitle', { field: dimLabel(barDim.value) }) : t('volume.chartBarTierTitle')) : barDim.value ? t('volume.chartMeasureBarTitle', { metric: ml, field: dimLabel(barDim.value) }) : t('volume.chartMeasureLineTitle', { metric: ml })
    return { id, type, metric: m, title, svg: barChartSvg({ title, bars, fmt }), table: { head: ['', ml], rows: bars.map((b) => [b.label, fmt(b.value)]) } }
  }
  if (type === 'donut') {
    let items
    let title: string
    if (m === 'tiers') {
      items = ser.map((s) => ({ label: s.label, value: seriesValue(d.totals, s), color: s.color }))
      title = t('volume.chartPieTitle')
    } else {
      if (!barDim.value || !isAdditive(m)) return null
      const c = categoriesFor(m)
      items = c.names.map((name, i) => ({ label: name, value: num(c.rows[i][m]), color: c.otherLast && i === c.names.length - 1 ? OTHER_COLOR : CATEGORICAL[i % CATEGORICAL.length] }))
      title = t('volume.chartDonutTitle', { metric: ml, field: dimLabel(barDim.value) })
    }
    // Slices under 3 % fold into "Lainnya" (the table keeps every slice).
    const shown = foldSmall(items, 3, t('volume.chartOther'))
    const { totals, series: sser } = shareSeries(shown)
    const total = items.reduce((a, b) => a + b.value, 0)
    const svg = pieChartSvg({ title, totals, series: sser, fmt, pct: fmtPct, totalLabel: m === 'tiers' ? metricLabel('grand_total') : ml })
    return { id, type, metric: m, title, svg, table: { head: ['', ml, '%'], rows: items.map((x) => [x.label, fmt(x.value), total ? fmtPct((100 * x.value) / total) : '—']) } }
  }
  if (type === 'combo') {
    const combo = matrix.value.combo
    if (!combo) return null
    const barM = combo.bar.includes(m) ? m : combo.bar[0]
    const lineM = combo.line.includes(chartMetric.value) ? chartMetric.value : combo.line[0]
    // Per value of the field when there is no Periode, else per month.
    const byCat = Boolean(barDim.value) && !applied.value.groupBy.includes('period')
    const c = byCat ? categoriesFor('avg_berat') : null
    const rows = c ? c.rows : d.byPeriod
    const labels = c ? c.names : periodAxis(periods)
    const tips = c ? c.names : periodTips(periods)
    const title = t('volume.chartComboTitle', { bar: chartMetricLabel(barM), line: chartMetricLabel(lineM) })
    const barVals = rows.map((r) => num(r[barM]))
    const lineVals = rows.map((r) => (r[lineM] === null || r[lineM] === undefined ? NaN : num(r[lineM])))
    const svg = comboChartSvg({ title, labels, tips, bar: { label: chartMetricLabel(barM), values: barVals, fmt: fmtFor(barM) }, line: { label: chartMetricLabel(lineM), values: lineVals, fmt: fmtFor(lineM) } })
    return { id: `combo:${barM}:${lineM}`, type, metric: barM, title, svg, table: { head: [byCat && barDim.value ? dimLabel(barDim.value) : dimLabel('period'), chartMetricLabel(barM), chartMetricLabel(lineM)], rows: rows.map((_, i) => [tips[i], fmtFor(barM)(barVals[i]), Number.isFinite(lineVals[i]) ? fmtFor(lineM)(lineVals[i]) : '—']) } }
  }
  if (type === 'topn') {
    if (!barDim.value) return null
    const c = categoriesFor(m)
    const bars: Bar[] = c.names.map((name, i) => {
      const v = valueOf(c.rows[i], ser)
      return { label: name, value: v, color: c.otherLast && i === c.names.length - 1 ? OTHER_COLOR : BAR_COLORS[0], tip: `${name}\n${m === 'tiers' ? metricLabel('grand_total') : ml}: ${fmt(v)}` }
    })
    const groups = chartData.value?.byCategory?.groups || bars.length
    const title = t('volume.chartTopTitle', { n: c.otherLast ? bars.length - 1 : bars.length, field: dimLabel(barDim.value), metric: m === 'tiers' ? metricLabel('grand_total') : ml })
    return { id, type, metric: m, title, svg: hbarChartSvg({ title, bars, fmt }), table: { head: [dimLabel(barDim.value), ml], rows: bars.map((b) => [b.label, fmt(b.value)]) }, note: groups > bars.length ? t('volume.chartBarTop', { count: formatNumber(groups), other: t('volume.chartOther') }) : undefined }
  }
  if (type === 'mix') {
    if (!series.value.length) return null
    const byCat = Boolean(barDim.value) && !applied.value.groupBy.includes('period')
    const c = byCat ? categoriesFor('grand_total') : null
    const rows = c ? c.rows : d.byPeriod
    const labels = c ? c.names : periodAxis(periods)
    const title = t('volume.chartMixTitle', { by: c && barDim.value ? dimLabel(barDim.value) : t('volume.chartPerMonth') })
    const svg = stackedBarChartSvg({ title, labels, tips: c ? c.names : periodTips(periods), rows, series: series.value, fmt: fmtCount, totalLabel: metricLabel('grand_total'), percent: true, pct: fmtPct })
    return {
      id, type, metric: 'tiers', title, svg,
      table: { head: ['', ...series.value.map((s) => s.label)], rows: rows.map((r, i) => { const tot = valueOf(r, series.value); return [labels[i], ...series.value.map((s) => (tot ? fmtPct((100 * seriesValue(r, s)) / tot) : '—'))] }) },
    }
  }
  if (type === 'cross') {
    const x = d.byCross
    if (!x || !x.rows.length) return x && x.tooMany ? { id, type, metric: m, title: chartTypeLabel('cross'), svg: '', table: { head: [], rows: [] }, note: t('volume.chartCrossTooMany') } : null
    const [da, db] = x.dims
    const cm: ChartMetric = isAdditive(m) && m !== 'tiers' ? m : 'grand_total'
    const sum = (key: string): Map<string, number> => {
      const out = new Map<string, number>()
      for (const r of x.rows) out.set(String(r[key] ?? ''), (out.get(String(r[key] ?? '')) || 0) + num(r[cm]))
      return out
    }
    // Top 10 of field 1, top 7 of field 2 (+ "Lainnya"), biggest first; colour follows the value of field 2.
    const aKeys = [...sum(da).entries()].sort((p, q) => q[1] - p[1]).slice(0, 10).map(([k]) => k)
    const bAll = [...sum(db).entries()].sort((p, q) => q[1] - p[1]).map(([k]) => k)
    const bKeys = bAll.slice(0, bAll.length > CATEGORICAL.length ? CATEGORICAL.length - 1 : CATEGORICAL.length)
    const restB = bAll.slice(bKeys.length)
    const xs: ChartSeries[] = bKeys.map((k, i) => ({ key: `b${i}`, label: formatField(db, k), color: CATEGORICAL[i], keys: [`b${i}`] }))
    if (restB.length) xs.push({ key: 'b_rest', label: t('volume.chartOther'), color: OTHER_COLOR, keys: ['b_rest'] })
    const rows: Row[] = aKeys.map((ak) => {
      const row: Row = {}
      for (const r of x.rows) {
        if (String(r[da] ?? '') !== ak) continue
        const i = bKeys.indexOf(String(r[db] ?? ''))
        const k = i >= 0 ? `b${i}` : 'b_rest'
        row[k] = num(row[k]) + num(r[cm])
      }
      return row
    })
    const labels = aKeys.map((k) => formatField(da, k))
    const title = t('volume.chartCrossTitle', { a: dimLabel(da), b: dimLabel(db), metric: chartMetricLabel(cm) })
    const svg = stackedBarChartSvg({ title, labels, tips: labels, rows, series: xs, fmt: fmtFor(cm), totalLabel: chartMetricLabel(cm) })
    return { id: `cross:${cm}`, type, metric: cm, title, svg, table: { head: [dimLabel(da), ...xs.map((s) => s.label)], rows: rows.map((r, i) => [labels[i], ...xs.map((s) => fmtFor(cm)(seriesValue(r, s)))]) } }
  }
  if (type === 'histogram') {
    const h = d.byBerat
    if (!h || (!h.bins.length && !h.invalid)) return null
    const label = (b: { from: number; to: number | null }): string => (b.to === null ? `> ${b.from}` : `${b.from}–${b.to}`)
    const bars: Bar[] = h.bins.map((b) => ({ label: label(b), value: b.grand_total, color: BAR_COLORS[0], tip: `${label(b)} kg\n${metricLabel('grand_total')}: ${fmtCount(b.grand_total)}` }))
    if (h.invalid) bars.push({ label: t('volume.chartInvalidShort'), value: h.invalid, color: OTHER_COLOR, tip: `${metricLabel('t_invalid')}\n${metricLabel('grand_total')}: ${fmtCount(h.invalid)}` })
    const title = t('volume.chartHistTitle')
    return { id, type, metric: 'grand_total', title, svg: barChartSvg({ title, bars, fmt: fmtCount }), table: { head: [`${dimLabel('berat')}`, metricLabel('grand_total')], rows: bars.map((b) => [b.label, fmtCount(b.value)]) } }
  }
  return null
}
/** The collective charts on screen: every visible type for the chart metric on screen. */
const chartBlocks = computed<ChartBlock[]>(() =>
  matrix.value.visible.filter((type) => type !== 'wilayah').map((type) => buildBlock(type, variantFor(matrix.value, type, chartMetric.value))).filter((b): b is ChartBlock => Boolean(b))
)

// Hover tooltip: every mark carries its own text in data-tip (one tooltip per chart box).
const tip = ref<{ id: string; text: string; x: number; y: number } | null>(null)
function onChartMove(id: string, e: MouseEvent): void {
  const el = (e.target as Element | null)?.closest?.('[data-tip]')
  const box = (e.currentTarget as HTMLElement | null)?.getBoundingClientRect()
  tip.value = el && box ? { id, text: el.getAttribute('data-tip') || '', x: e.clientX - box.left, y: e.clientY - box.top } : null
}
watch(chartBlocks, () => (tip.value = null))

// Per-wilayah charts (every wilayah + Periode): one chart per wilayah of the
// chart metric on screen — tiers as stacked bars per month, a measure as bars
// per month. Shown a page at a time (bounded DOM); the export draws them all.
const WIL_PAGE = 6
const wilPage = ref(1)
const wilayahRows = computed<Map<string, Row[]>>(() => {
  const map = new Map<string, Row[]>()
  for (const r of chartData.value?.byWilayah || []) {
    const name = String(r.wilayah ?? '')
    if (!map.has(name)) map.set(name, [])
    ;(map.get(name) as Row[]).push(r)
  }
  return map
})
const wilayahNames = computed(() => [...wilayahRows.value.keys()])
const showPerWilayah = computed(() => matrix.value.visible.includes('wilayah') && wilayahNames.value.length > 0 && chartHasData.value)
const wilPages = computed(() => Math.max(1, Math.ceil(wilayahNames.value.length / WIL_PAGE)))
const wilVisible = computed(() => wilayahNames.value.slice((wilPage.value - 1) * WIL_PAGE, wilPage.value * WIL_PAGE))
watch(chartData, () => (wilPage.value = 1))
const wilayahMetric = computed(() => variantFor(matrix.value, 'wilayah', chartMetric.value))
const wilayahTitle = (name: string, m: ChartMetric): string => t('volume.chartWilayahTitle', { wilayah: name || t('volume.emptyValue'), metric: chartMetricLabel(m) })
function wilayahSvg(name: string, m: ChartMetric): string | null {
  const d = chartData.value
  if (!d) return null
  const periods = periodsOf(d)
  const byP = new Map((wilayahRows.value.get(name) || []).map((r) => [String(r.period), r]))
  const rows = periods.map((p) => byP.get(p) || ({ period: p } as Row))
  const fmt = fmtFor(m)
  const title = wilayahTitle(name, m)
  if (m === 'tiers') {
    if (!series.value.length) return null
    return stackedBarChartSvg({ title, labels: periodAxis(periods), tips: periodTips(periods), rows, series: series.value, fmt, totalLabel: metricLabel('grand_total'), width: 560 })
  }
  return barChartSvg({ title, bars: periodBars({ labels: periodAxis(periods), tips: periodTips(periods), rows, series: measureSeries(m, metricLabel(m)), fmt }), fmt, width: 560 })
}
const wilayahSvgs = computed(() => wilVisible.value.map((name) => ({ name, title: wilayahTitle(name, wilayahMetric.value), svg: wilayahSvg(name, wilayahMetric.value) })))
const wilTip = ref<{ name: string; text: string; x: number; y: number } | null>(null)
function onWilayahMove(name: string, e: MouseEvent): void {
  const el = (e.target as Element | null)?.closest?.('[data-tip]')
  const box = (e.currentTarget as HTMLElement | null)?.getBoundingClientRect()
  wilTip.value = el && box ? { name, text: el.getAttribute('data-tip') || '', x: e.clientX - box.left, y: e.clientY - box.top } : null
}

/** SVG → canvas → base64 PNG / JPEG (scale 2 — 1.5 for the smaller per-wilayah charts —, ≤ 4000 px a side as the server allows). */
function rasterize(svg: string, maxScale = 2): Promise<{ png: string; jpeg: string }> {
  return new Promise((resolve, reject) => {
    const { width, height } = svgSize(svg)
    const scale = Math.min(maxScale, 4000 / width, 4000 / height)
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
/**
 * Every chart of the export (exportChartList), as shown: the visible collective
 * charts (each metric of the multi-metric types), comparing wilayah, combo,
 * Top-N and — .xlsx with the per-wilayah grid shown — one chart per wilayah.
 */
async function chartImages(format: ExportFormat): Promise<ChartImage[]> {
  const out: ChartImage[] = []
  const seen = new Set<string>()
  for (const c of exportChartList(matrix.value, chartMetric.value, showPerWilayah.value ? wilayahNames.value : [], format)) {
    const wil = c.section === 'wilayah'
    const b = wil ? null : buildBlock(c.type, c.metric)
    const svg = wil ? wilayahSvg(c.wilayah || '', c.metric) : b && b.svg
    if (!svg) continue
    const key = wil ? `w:${c.wilayah}` : (b as ChartBlock).id
    if (seen.has(key)) continue
    seen.add(key)
    const img = await rasterize(svg, wil ? 1.5 : 2)
    const title = wil ? wilayahTitle(c.wilayah || '', c.metric) : (b as ChartBlock).title
    const group = t(`volume.chartGroups.${c.group}` as MessageKey)
    out.push(format === 'pdf' ? { title, jpeg: img.jpeg, section: c.section, group } : { title, png: img.png, section: c.section, group })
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

// Paged (newest month first) for the APPLIED wilayah + months; a page change
// keeps the range, the wilayah, the tiers and the filters.
const SNAP_PAGE_SIZES = [6, 12, 24, 48]
const snapshots = ref<VolumeSnapshot[]>([])
const snapPage = ref(1)
const snapPageSize = ref(12)
const snapTotal = ref(0)
const snapPages = computed(() => Math.max(1, Math.ceil(snapTotal.value / snapPageSize.value)))
const loadingSnaps = ref(false)
const snapError = ref('')
const snapSort = ref<SnapshotSort>('period')
const snapDir = ref<'asc' | 'desc'>('desc')
const snapQuery = () => ({
  wilayahId: applied.value.wilayahId,
  periodFrom: applied.value.periodFrom,
  periodTo: applied.value.periodTo,
  page: snapPage.value,
  pageSize: snapPageSize.value,
  sort: snapSort.value,
  dir: snapDir.value,
})
/** Sort the breakdown (kept while paging); a new column starts on page 1. */
function setSnapSort(key: SnapshotSort): void {
  if (loadingSnaps.value) return
  if (snapSort.value === key) snapDir.value = snapDir.value === 'asc' ? 'desc' : 'asc'
  else {
    snapSort.value = key
    snapDir.value = key === 'wilayah' ? 'asc' : 'desc'
  }
  snapPage.value = 1
  void loadSnapshots()
}
function setSnapPage(r: { snapshots: VolumeSnapshot[]; total: number; page: number }): void {
  snapshots.value = r.snapshots
  snapTotal.value = r.total
  snapPage.value = r.page
}
let snapSeq = 0
async function loadSnapshots(): Promise<void> {
  if (!started.value || !options.value || scopeMissing.value) return
  const seq = ++snapSeq
  loadingSnaps.value = true
  snapError.value = ''
  try {
    const r = await getSnapshots(snapQuery())
    if (seq === snapSeq) setSnapPage(r)
  } catch (err) {
    if (seq === snapSeq) snapError.value = apiErrorMessage(err, 'volume.loadFailed')
  } finally {
    if (seq === snapSeq) loadingSnaps.value = false
  }
}
function goSnapPage(n: number): void {
  if (loadingSnaps.value || n < 1 || n > snapPages.value || n === snapPage.value) return
  snapPage.value = n
  void loadSnapshots()
}
function setSnapPageSize(n: number): void {
  if (!SNAP_PAGE_SIZES.includes(n) || n === snapPageSize.value) return
  snapPageSize.value = n
  snapPage.value = 1
  void loadSnapshots()
}
/** Page buttons around the current one (1 … 4 5 6 … 20). */
const snapPageList = computed<Array<number | null>>(() => {
  const n = snapPages.value
  const c = snapPage.value
  const want = new Set([1, n, c - 1, c, c + 1].filter((x) => x >= 1 && x <= n))
  const out: Array<number | null> = []
  let prev = 0
  for (const x of [...want].sort((a, b) => a - b)) {
    if (x - prev > 1) out.push(null)
    out.push(x)
    prev = x
  }
  return out
})

// ---------------------------------------------------------------------------
// Upload queue
// ---------------------------------------------------------------------------

const uploadWilayah = ref<number | null>(null)
const dateBasis = ref<DateBasis>('transaksi')
const lpbFile = ref<PickedFile | null>(null)
const uploadPct = ref(0)
const uploadNotice = ref<{ kind: 'error' | 'success'; text: string } | null>(null)
const jobs = ref<VolumeJob[]>([])
const anyActive = computed(() => jobs.value.some((j) => jobActive(j.status)))

/** Local file or Data Warrior file (format + size already checked by the zone / the server). */
function onLpbPick(p: PickedFile): void {
  lpbFile.value = p
  uploadNotice.value = null
  if (p.file && options.value) {
    const problem = uploadProblem(p.file, options.value.limits.maxUploadMb, ['xlsx', 'csv'])
    if (problem) uploadNotice.value = { kind: 'error', text: t(problem, { max: options.value.limits.maxUploadMb }) }
  }
}
const uploadAction = useAsyncAction(async (): Promise<void> => {
  const f = lpbFile.value
  const w = locked.value && options.value?.scope.wilayahId ? options.value.scope.wilayahId : uploadWilayah.value
  if (!f || !w || !options.value) return
  const problem = f.file ? uploadProblem(f.file, options.value.limits.maxUploadMb, ['xlsx', 'csv']) : null
  if (problem) {
    uploadNotice.value = { kind: 'error', text: t(problem, { max: options.value.limits.maxUploadMb }) }
    return
  }
  uploadNotice.value = null
  uploadPct.value = 0
  try {
    if (f.source === 'data_warrior' && f.dw) await uploadLpbFromDataWarrior(f.dw.id, { wilayahId: w, dateBasis: dateBasis.value })
    else if (f.file) await uploadLpb(f.file, { wilayahId: w, dateBasis: dateBasis.value }, (p) => (uploadPct.value = p))
    uploadNotice.value = { kind: 'success', text: t('volume.uploadQueued', { name: f.name }) }
    lpbFile.value = null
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
  if (wasActive && !active && started.value) await Promise.all([loadSnapshots(), loadPivot(), loadChart()]) // a job just finished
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
    readGate()
    if (locked.value) gateWilayah.value = String(options.value.scope.wilayahId || '')
    applied.value = snapshotDraft()
  } catch (err) {
    optionsError.value = apiErrorMessage(err, 'volume.loadFailed')
    return
  }
  if (scopeMissing.value) return
  // Nothing is calculated before the gate (wilayah + months) is applied.
  await Promise.all([loadPresets(), loadTierState(), refreshJobs()])
})
onBeforeUnmount(() => {
  if (pollTimer) clearTimeout(pollTimer)
})

// No watcher on the draft: requests start only from Tampilkan Analisis (gate),
// Terapkan & Hitung (applyDraft), the sort / page buttons, a finished job and a tier save.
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
          <FileSourceZone
            accept=".xlsx,.csv"
            :max-mb="options.limits.maxUploadMb"
            :busy="uploadAction.pending"
            :picked="lpbFile"
            input-testid="volume-upload-file"
            @pick="onLpbPick"
            @problem="(m) => (uploadNotice = { kind: 'error', text: m })"
          />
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

      <!-- Gate: wilayah + month range first; nothing is calculated before "Tampilkan Analisis" -->
      <section v-if="!started" class="card space-y-4 border-2 border-brand-200 p-6" data-testid="volume-gate">
        <div class="flex items-start gap-3">
          <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700"><CalendarRange :size="20" /></span>
          <div>
            <h2 class="text-base font-bold text-slate-900">{{ t('volume.gateTitle') }}</h2>
            <p class="text-sm text-slate-600">{{ t('volume.gateHint') }}</p>
          </div>
        </div>
        <div class="grid gap-4 md:grid-cols-3">
          <div>
            <label class="label" for="volume-gate-wilayah">{{ t('loaderScan.wilayah') }}</label>
            <div v-if="locked" class="input flex items-center gap-2 bg-sky-50 font-semibold text-sky-900" data-testid="volume-gate-wilayah-locked">
              <Lock :size="14" class="shrink-0 text-brand-500" /><span class="truncate">{{ lockedName }}</span>
            </div>
            <select v-else id="volume-gate-wilayah" v-model="gateWilayah" class="input" data-testid="volume-gate-wilayah">
              <option value="" disabled>{{ t('volume.gateChooseWilayah') }}</option>
              <option v-for="w in options.wilayah" :key="w.id" :value="String(w.id)">{{ w.name }}</option>
              <option value="all">{{ t('loaderScanHistory.allWilayah') }}</option>
            </select>
          </div>
          <div>
            <label class="label" for="volume-gate-from">{{ t('volume.periodFrom') }}</label>
            <input id="volume-gate-from" v-model="gateFrom" type="month" class="input" data-testid="volume-gate-from" />
            <p v-if="gateFrom && monthName(gateFrom, locale)" class="mt-1 text-xs text-slate-500">{{ monthName(gateFrom, locale) }}</p>
          </div>
          <div>
            <label class="label" for="volume-gate-to">{{ t('volume.periodTo') }}</label>
            <input id="volume-gate-to" v-model="gateTo" type="month" class="input" data-testid="volume-gate-to" />
            <p v-if="gateTo && monthName(gateTo, locale)" class="mt-1 text-xs text-slate-500">{{ monthName(gateTo, locale) }}</p>
          </div>
        </div>
        <p v-if="gateWilayah === 'all'" class="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800" data-testid="volume-gate-all-note">{{ t('volume.gateAllNote') }}</p>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <p class="text-sm" :class="gateProblem ? 'text-rose-700' : 'text-slate-500'" data-testid="volume-gate-problem">{{ gateProblem ? t(gateProblem) : t('volume.gateReady') }}</p>
          <LoadingButton class="btn btn-primary" :disabled="!!gateProblem" data-testid="volume-gate-start" @click="startAnalysis">
            <BarChart3 :size="16" /> {{ t('volume.gateStart') }}
          </LoadingButton>
        </div>
      </section>

      <template v-else>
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
        <p v-if="snapError" class="mx-5 mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="volume-snapshots-error">{{ snapError }}</p>
        <div class="relative" :aria-busy="loadingSnaps">
        <div v-if="loadingSnaps" class="absolute inset-0 z-20 flex items-start justify-center bg-white/50 pt-6" role="status" aria-live="polite" data-testid="volume-snapshots-loading">
          <span class="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-semibold text-brand-800 shadow-md ring-1 ring-brand-200">
            <Loader2 :size="16" class="animate-spin text-brand-600" /> {{ t('volume.loadingCalc') }}
          </span>
        </div>
        <p v-if="!snapshots.length" class="min-h-[4rem] px-5 py-6 text-sm text-slate-500" data-testid="volume-snapshots-empty">{{ loadingSnaps ? '' : t('volume.noData') }}</p>
        <div v-else class="overflow-x-auto">
          <table class="min-w-full text-sm">
            <thead class="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th class="cursor-pointer select-none px-4 py-2" data-snap-sort="period" @click="setSnapSort('period')">
                  {{ t('volume.dims.period') }}<template v-if="snapSort === 'period'"> {{ snapDir === 'asc' ? '↑' : '↓' }}</template>
                </th>
                <th class="px-4 py-2" data-col="period_name">{{ t('volume.monthName') }}</th>
                <th v-if="!applied.wilayahId" class="cursor-pointer select-none px-4 py-2" data-snap-sort="wilayah" @click="setSnapSort('wilayah')">
                  {{ t('volume.dims.wilayah') }}<template v-if="snapSort === 'wilayah'"> {{ snapDir === 'asc' ? '↑' : '↓' }}</template>
                </th>
                <th class="px-4 py-2">{{ t('volume.file') }}</th>
                <th v-for="k in bucketKeys" :key="k" class="whitespace-nowrap px-4 py-2 text-right" :data-bucket="k">{{ metricLabel(k) }}</th>
                <th class="cursor-pointer select-none px-4 py-2 text-right" data-snap-sort="total" @click="setSnapSort('total')">
                  {{ metricLabel('grand_total') }}<template v-if="snapSort === 'total'"> {{ snapDir === 'asc' ? '↑' : '↓' }}</template>
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <tr v-for="s in snapshots" :key="s.id" data-testid="volume-snapshot-row">
                <td class="px-4 py-2 font-semibold text-slate-800">{{ s.period }}</td>
                <td class="whitespace-nowrap px-4 py-2 text-slate-700" data-testid="volume-snapshot-month">{{ monthName(s.period, locale, 'month') }}</td>
                <td v-if="!applied.wilayahId" class="px-4 py-2">{{ s.wilayah }}</td>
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
        </div>
        <!-- Breakdown pagination: keeps the applied wilayah, months, tiers and filters -->
        <div v-if="snapTotal" class="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-5 py-3 text-sm" data-testid="volume-snapshots-pager">
          <div class="flex items-center gap-2 text-slate-600">
            <label for="volume-snap-size" class="text-xs">{{ t('volume.snapPageSize') }}</label>
            <select
              id="volume-snap-size"
              class="input w-auto py-1 text-xs"
              :value="snapPageSize"
              :disabled="loadingSnaps"
              data-testid="volume-snap-size"
              @change="setSnapPageSize(Number(($event.target as HTMLSelectElement).value))"
            >
              <option v-for="n in SNAP_PAGE_SIZES" :key="n" :value="n">{{ n }}</option>
            </select>
            <span class="text-xs text-slate-500" data-testid="volume-snap-info">{{ t('volume.snapPageInfo', { page: snapPage, pages: snapPages, total: formatNumber(snapTotal) }) }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-1">
            <button type="button" class="btn btn-secondary btn-sm" :disabled="loadingSnaps || snapPage <= 1" data-testid="volume-snap-prev" @click="goSnapPage(snapPage - 1)">{{ t('common.prev') }}</button>
            <template v-for="(n, i) in snapPageList" :key="`p${i}`">
              <span v-if="n === null" class="px-1 text-slate-400">…</span>
              <button
                v-else
                type="button"
                class="min-w-[2rem] rounded-lg border px-2 py-1 text-xs font-semibold disabled:cursor-wait"
                :class="n === snapPage ? 'border-brand-500 bg-brand-600 text-white' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'"
                :aria-current="n === snapPage ? 'page' : undefined"
                :disabled="loadingSnaps"
                :data-page="n"
                data-testid="volume-snap-page"
                @click="goSnapPage(n)"
              >
                {{ n }}
              </button>
            </template>
            <button type="button" class="btn btn-secondary btn-sm" :disabled="loadingSnaps || snapPage >= snapPages" data-testid="volume-snap-next" @click="goSnapPage(snapPage + 1)">{{ t('common.next') }}</button>
          </div>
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
              :class="draftPreset === p.key ? 'border-brand-500 bg-brand-600 text-white shadow-sm' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-60'"
              :aria-pressed="draftPreset === p.key"
              :data-preset="p.key"
              @click="applyPreset(p, p.key)"
            >
              {{ t(`volume.builtinPresets.${p.key}` as MessageKey) }}
            </button>
            <!-- No preset (or a preset changed by hand): the draft is a custom selection -->
            <span
              class="inline-flex items-center rounded-full border px-3 py-1 text-xs font-semibold"
              :class="draftPreset === null ? 'border-slate-500 bg-slate-700 text-white' : 'border-dashed border-slate-300 text-slate-400'"
              :aria-current="draftPreset === null ? 'true' : undefined"
              data-testid="volume-preset-custom"
            >{{ t('volume.presetCustom') }}</span>
            <span
              v-for="p in presets"
              :key="`saved-${p.id}`"
              class="inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-semibold"
              :class="draftPreset === `saved-${p.id}` ? 'border-brand-500 bg-brand-600 text-white' : 'border-brand-200 bg-brand-50 text-brand-800'"
              data-testid="volume-saved-preset"
            >
              <button type="button" @click="applyPreset(p, `saved-${p.id}`)">{{ p.name }}<template v-if="p.shared && !p.mine"> · {{ p.owner }}</template></button>
              <button v-if="p.mine || authStore.isSuperAdmin" type="button" class="text-brand-500 hover:text-brand-800" :aria-label="t('volume.presetDelete')" @click="removePreset(p)"><X :size="12" /></button>
            </span>
          </div>
        </div>
        <div>
          <p class="label">{{ t('volume.groupBy', { max: MAX_GROUP_BY }) }}</p>
          <div class="flex flex-wrap gap-2" data-testid="volume-groupby">
            <label v-for="key in groupKeys" :key="key" class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs" :class="groupBy.includes(key) ? 'border-brand-400 bg-brand-50 font-semibold text-brand-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="groupBy.includes(key)" :disabled="!groupBy.includes(key) && groupFull" :data-field="key" @change="onToggleGroup(key)" />
              <span
                v-if="groupBy.includes(key)"
                class="inline-flex h-4 min-w-[1rem] items-center justify-center rounded-full bg-brand-600 px-1 text-[10px] font-bold text-white"
                :data-group-order="draftGroupOrder.indexOf(key) + 1"
                data-testid="volume-group-order"
              >{{ draftGroupOrder.indexOf(key) + 1 }}</span>
              {{ dimLabel(key) }}
            </label>
          </div>
          <p v-if="draftGroupOrder.length" class="mt-2 text-xs text-slate-600" data-testid="volume-group-hierarchy">
            {{ t('volume.groupOrderLabel') }}
            <template v-for="(k, i) in draftGroupOrder" :key="k">
              <span class="font-semibold text-slate-800">{{ i + 1 }}. {{ dimLabel(k) }}</span><span v-if="i < draftGroupOrder.length - 1" class="text-slate-400"> → </span>
            </template>
            <template v-if="draftTree"> · {{ t('volume.groupTreeHint') }}</template>
          </p>
        </div>
        <div class="space-y-2">
          <p class="label">{{ t('volume.metricsLabel') }}</p>
          <p v-if="!metrics.length" class="text-xs font-semibold text-amber-800" data-testid="volume-metrics-empty-hint">{{ t('volume.metricsChooseHint') }}</p>
          <div class="flex flex-wrap items-center gap-2" data-testid="volume-metrics-tiers">
            <span class="text-xs font-semibold text-slate-500">{{ t('volume.metricsTiers') }}:</span>
            <label class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold" :class="allTiersOn ? 'border-emerald-400 bg-emerald-50 text-emerald-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="allTiersOn" data-metric="tiers" @change="onToggleAllTiers()" />
              {{ t('volume.metricsAllTiers') }}
            </label>
            <label v-for="k in tierMetrics" :key="k" class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs" :class="metrics.includes(k) ? 'border-emerald-400 bg-emerald-50 text-emerald-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="metrics.includes(k)" :data-metric="k" @change="onToggleMetric(k)" />
              {{ metricLabel(k) }}
            </label>
          </div>
          <div class="flex flex-wrap items-center gap-2" data-testid="volume-metrics">
            <span class="text-xs font-semibold text-slate-500">{{ t('volume.metricsOther') }}:</span>
            <label v-for="k in otherMetrics" :key="k" class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs" :class="metrics.includes(k) ? 'border-emerald-400 bg-emerald-50 text-emerald-900' : 'border-slate-200 text-slate-700'">
              <input type="checkbox" class="h-3.5 w-3.5" :checked="metrics.includes(k)" :data-metric="k" @change="onToggleMetric(k)" />
              {{ metricLabel(k) }}
            </label>
          </div>
        </div>
        <!-- Charts shown (draft, applied with Terapkan; a chart the draft selection cannot draw is disabled with its reason) -->
        <div class="space-y-1">
          <p class="label">{{ t('volume.chartsShown') }}</p>
          <div class="flex flex-wrap gap-2" data-testid="volume-chart-toggles">
            <label
              v-for="type in CHART_TYPES"
              :key="type"
              class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs"
              :class="[charts.includes(type) && !draftMatrix.available[type] ? 'border-brand-400 bg-brand-50 font-semibold text-brand-900' : 'border-slate-200 text-slate-700', draftMatrix.available[type] ? 'opacity-50' : '']"
              :title="draftMatrix.available[type] ? t(draftMatrix.available[type] as MessageKey) : undefined"
            >
              <input type="checkbox" class="h-3.5 w-3.5" :checked="charts.includes(type)" :data-chart-toggle="type" :data-available="draftMatrix.available[type] ? 'no' : 'yes'" @change="onToggleChart(type)" />
              {{ chartTypeLabel(type) }}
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
                :class="[(filters[filterDim] || []).includes(v.value) ? 'border-brand-500 bg-brand-600 text-white' : 'border-slate-200 bg-white text-slate-700']"
                @click="toggleFilterValue(filterDim, v.value)"
              >
                {{ v.value === '' ? t('volume.emptyValue') : v.value }} ({{ formatNumber(v.rows) }})
              </button>
            </div>
          </div>
        </div>
        <div v-if="activeFilters.length" class="flex flex-wrap gap-2" data-testid="volume-active-filters">
          <span v-for="[dim, vals] in activeFilters" :key="dim" class="inline-flex items-center gap-1 rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-700">
            {{ dimLabel(dim) }}: {{ vals.map((v) => (v === '' ? t('volume.emptyValue') : v)).join(', ') }}
            <button type="button" :aria-label="t('volume.filterClear')" @click="clearFilter(dim)"><X :size="12" /></button>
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

      <!-- Apply bar: the controls above only edit a draft; Terapkan & Hitung runs the pivot + charts -->
      <div class="sticky bottom-3 z-30" data-testid="volume-apply-bar">
        <div class="flex flex-wrap items-center gap-3 rounded-2xl border px-4 py-3 shadow-lg" :class="draftDirty ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-white'">
          <div class="min-w-[14rem] flex-1">
            <span v-if="!hasApplied" class="inline-flex items-center gap-1.5 rounded-full bg-sky-100 px-2.5 py-0.5 text-xs font-semibold text-sky-900" data-testid="volume-not-calculated">
              <AlertCircle :size="13" /> {{ t('volume.notCalculatedBadge') }}
            </span>
            <span v-else-if="draftDirty" class="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900" data-testid="volume-dirty-badge">
              <AlertCircle :size="13" /> {{ t('volume.dirtyBadge') }}
            </span>
            <span v-else class="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700" data-testid="volume-applied-state">
              <CheckCircle2 :size="13" /> {{ t('volume.appliedState') }}
            </span>
            <p class="mt-0.5 text-xs text-slate-600">{{ t('volume.applyHint') }}</p>
            <p v-if="metricsMissing && !metrics.length" class="mt-1 inline-flex items-center gap-1.5 rounded-md bg-rose-50 px-2 py-1 text-xs font-semibold text-rose-700" role="alert" data-testid="volume-metrics-required">
              <AlertCircle :size="13" /> {{ t('volume.metricsRequired') }}
            </p>
          </div>
          <button type="button" class="btn btn-secondary" :disabled="!draftDirty" data-testid="volume-discard" @click="discardDraft">
            <Undo2 :size="16" /> {{ t('volume.discardDraft') }}
          </button>
          <LoadingButton
            class="btn btn-primary"
            :loading="applyLoading"
            :loading-text="t('volume.applying')"
            :disabled="!applyEnabled"
            data-testid="volume-apply"
            @click="applyDraft"
          >
            <Calculator :size="16" /> {{ t('volume.apply') }}
          </LoadingButton>
        </div>
      </div>

      <!-- Before the first Terapkan & Hitung: nothing is calculated, the page waits for the metrics -->
      <section v-if="!hasApplied" class="card border-2 border-dashed border-brand-200 px-5 py-8 text-center" data-testid="volume-await-apply">
        <Calculator :size="28" class="mx-auto text-brand-500" />
        <h2 class="mt-2 text-base font-bold text-slate-900">{{ t('volume.awaitApplyTitle') }}</h2>
        <p class="mx-auto mt-1 max-w-xl text-sm text-slate-600">{{ t('volume.awaitApplyHint') }}</p>
      </section>

      <!-- Charts: every shown chart type of the applied selection (chartMatrix) -->
      <section v-if="hasApplied" class="card overflow-hidden" data-testid="volume-charts">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-3">
          <div>
            <h2 class="text-base font-bold text-slate-900">{{ t('volume.chartsTitle') }}</h2>
            <p class="text-xs text-slate-500">{{ t('volume.chartsHint') }}</p>
          </div>
          <div class="flex flex-wrap items-center gap-3">
            <label class="flex items-center gap-2 text-xs font-semibold text-slate-600">
              {{ t('volume.chartMetricLabel') }}
              <select v-model="chartMetric" class="input !w-auto !py-1 text-xs" data-testid="volume-chart-metric">
                <option v-for="m in matrix.metrics" :key="m" :value="m">{{ chartMetricLabel(m) }}</option>
              </select>
            </label>
            <div v-if="matrix.visible.includes('compare')" class="flex gap-1 rounded-lg bg-slate-100 p-1" role="group" :aria-label="t('volume.chartTypes.compare')" data-testid="volume-compare-mode">
              <button type="button" class="rounded-md px-2.5 py-1 text-xs font-semibold" :class="!compareShare ? 'bg-white text-brand-800 shadow-sm' : 'text-slate-600'" :aria-pressed="!compareShare" data-compare="normal" @click="compareShare = false">{{ t('volume.compareNormal') }}</button>
              <button type="button" class="rounded-md px-2.5 py-1 text-xs font-semibold disabled:opacity-50" :class="compareShare ? 'bg-white text-brand-800 shadow-sm' : 'text-slate-600'" :aria-pressed="compareShare" :disabled="!isAdditive(variantFor(matrix, 'compare', chartMetric))" :title="t('volume.compareShareHint')" data-compare="share" @click="compareShare = true">{{ t('volume.compareShare') }}</button>
            </div>
          </div>
        </div>
        <div class="relative min-h-[14rem] p-5" :aria-busy="loadingChart">
          <div v-if="loadingChart" class="absolute inset-0 z-20 flex items-start justify-center bg-white/50 pt-16" role="status" aria-live="polite" data-testid="volume-chart-loading">
            <span class="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-semibold text-brand-800 shadow-md ring-1 ring-brand-200">
              <Loader2 :size="16" class="animate-spin text-brand-600" /> {{ t('volume.loadingCalc') }}
            </span>
          </div>
          <div class="space-y-5 transition-opacity" :class="loadingChart ? 'pointer-events-none opacity-40' : ''">
            <p v-if="chartError" class="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="volume-chart-error">{{ chartError }}</p>
            <!-- Chosen charts that this selection cannot draw, with the reason -->
            <ul v-if="matrix.hidden.length" class="space-y-1 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900" data-testid="volume-chart-hidden">
              <li v-for="h in matrix.hidden" :key="h.type" :data-type="h.type">
                <span class="font-semibold">{{ chartTypeLabel(h.type) }}</span> — {{ t(h.reason as MessageKey) }}
              </li>
            </ul>
            <p v-if="!chartHasData && !(loadingChart && !chartData)" class="rounded-lg bg-slate-50 px-3 py-6 text-center text-sm text-slate-500" data-testid="volume-chart-empty">{{ t('volume.chartEmpty') }}</p>
            <p v-else-if="chartData && !chartBlocks.length && !showPerWilayah" class="rounded-lg bg-slate-50 px-3 py-6 text-center text-sm text-slate-500" data-testid="volume-chart-none">{{ t('volume.chartNoneVisible') }}</p>
            <div v-for="b in chartBlocks" :key="b.id" class="space-y-2" data-testid="volume-chart-block" :data-chart="b.type" :data-metric="b.metric">
              <p class="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-800">
                <span class="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600">{{ chartTypeLabel(b.type) }}</span>
                <span v-if="matrix.perWilayah && b.type !== 'compare'" class="rounded-full bg-brand-50 px-2 py-0.5 text-xs font-semibold text-brand-800 ring-1 ring-brand-200" data-testid="volume-chart-collective">{{ t('volume.chartCollective') }}</span>
                <span data-testid="volume-chart-title">{{ b.title }}</span>
              </p>
              <div v-if="b.svg" class="chart-box relative" data-testid="volume-chart" :data-chart="b.type" @mousemove="onChartMove(b.id, $event)" @mouseleave="tip = null">
                <!-- eslint-disable-next-line vue/no-v-html -- SVG built from escaped aggregated numbers / labels (lib/volumeChart.ts) -->
                <div v-html="b.svg" />
                <div
                  v-if="tip && tip.id === b.id"
                  class="pointer-events-none absolute z-10 max-w-xs -translate-x-1/2 -translate-y-full whitespace-pre rounded-md bg-slate-900 px-2 py-1 text-xs text-white shadow-lg"
                  :style="{ left: `${tip.x}px`, top: `${tip.y - 10}px` }"
                  data-testid="volume-chart-tip"
                >
                  {{ tip.text }}
                </div>
              </div>
              <p v-if="b.note" class="text-xs text-slate-500">{{ b.note }}</p>
              <p v-if="b.metric === 'tiers' && chartFolded" class="text-xs text-slate-500" data-testid="volume-chart-folded">{{ t('volume.chartFoldNote') }}</p>
              <details v-if="b.table.rows.length" class="text-sm">
                <summary class="cursor-pointer text-xs font-semibold text-slate-600">{{ t('volume.chartTable') }}</summary>
                <div class="mt-2 overflow-x-auto">
                  <table class="min-w-full text-xs">
                    <thead class="bg-slate-50 text-left font-semibold text-slate-500">
                      <tr><th v-for="(h, i) in b.table.head" :key="i" class="whitespace-nowrap px-3 py-1.5" :class="i ? 'text-right' : ''">{{ h }}</th></tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">
                      <tr v-for="(r, i) in b.table.rows" :key="i">
                        <td v-for="(v, j) in r" :key="j" class="px-3 py-1.5" :class="j ? 'text-right tabular-nums' : 'text-slate-800'">{{ v }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </details>
            </div>
            <!-- Per wilayah: one chart per wilayah of the chart metric, a page of 6 at a time -->
            <div v-if="showPerWilayah" class="space-y-3 border-t border-slate-100 pt-4" data-testid="volume-chart-wilayah">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p class="text-sm font-bold text-slate-900">{{ t('volume.chartPerWilayahTitle') }}</p>
                  <p class="text-xs text-slate-500">{{ t('volume.chartPerWilayahHint', { metric: chartMetricLabel(wilayahMetric) }) }}</p>
                </div>
                <div v-if="wilPages > 1" class="flex items-center gap-2 text-xs text-slate-500">
                  <span data-testid="volume-chart-wilayah-page">{{ t('volume.chartWilayahPage', { from: (wilPage - 1) * WIL_PAGE + 1, to: Math.min(wilPage * WIL_PAGE, wilayahNames.length), total: wilayahNames.length }) }}</span>
                  <button type="button" class="btn btn-secondary btn-sm" :disabled="wilPage <= 1" data-testid="volume-chart-wilayah-prev" @click="wilPage--">{{ t('common.prev') }}</button>
                  <button type="button" class="btn btn-secondary btn-sm" :disabled="wilPage >= wilPages" data-testid="volume-chart-wilayah-next" @click="wilPage++">{{ t('common.next') }}</button>
                </div>
              </div>
              <div class="grid gap-4 lg:grid-cols-2">
                <div
                  v-for="w in wilayahSvgs"
                  :key="w.name"
                  class="chart-box relative rounded-lg border border-slate-100 p-2"
                  :data-wilayah="w.name"
                  data-testid="volume-chart-wilayah-item"
                  @mousemove="onWilayahMove(w.name, $event)"
                  @mouseleave="wilTip = null"
                >
                  <p class="px-1 pb-1 text-sm font-semibold text-slate-800" data-testid="volume-chart-wilayah-title">{{ w.title }}</p>
                  <!-- eslint-disable-next-line vue/no-v-html -- SVG built from escaped aggregated numbers / labels (lib/volumeChart.ts) -->
                  <div v-if="w.svg" v-html="w.svg" />
                  <div
                    v-if="wilTip && wilTip.name === w.name"
                    class="pointer-events-none absolute z-10 max-w-xs -translate-x-1/2 -translate-y-full whitespace-pre rounded-md bg-slate-900 px-2 py-1 text-xs text-white shadow-lg"
                    :style="{ left: `${wilTip.x}px`, top: `${wilTip.y - 10}px` }"
                  >
                    {{ wilTip.text }}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Pivot result -->
      <section v-if="hasApplied" class="card overflow-hidden" data-testid="volume-pivot">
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
              :disabled="busy || !result"
              data-testid="volume-export-xlsx"
              @click="exportAction.run('xlsx')"
            >
              <Download :size="16" /> {{ t('volume.exportXlsx') }}
            </LoadingButton>
            <LoadingButton class="btn btn-secondary" :loading="exportAction.pending" :disabled="busy || !result" data-testid="volume-export-pdf" @click="exportAction.run('pdf')">
              <Download :size="16" /> {{ t('volume.exportPdf') }}
            </LoadingButton>
            <LoadingButton class="btn btn-secondary" :loading="exportAction.pending" :disabled="busy || !result" data-testid="volume-export-csv" @click="exportAction.run('csv')">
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
                    {{ headerLabel(c) }}<template v-if="sort === c"> {{ dir === 'asc' ? '↑' : '↓' }}</template>
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-if="result && !result.total && applied.groupBy.length" data-testid="volume-pivot-empty">
                  <td :colspan="columns.length" class="px-4 py-6 text-center text-slate-500">{{ t('volume.noData') }}</td>
                </tr>
                <template v-for="(e, i) in pivotEntries" :key="i">
                  <!-- Group row (tree): its value once, indented by level, + the subtotals of its block -->
                  <tr v-if="e.type === 'group'" :class="GROUP_ROW_CLASS[Math.min(e.level, GROUP_ROW_CLASS.length - 1)]" :data-level="e.level" data-testid="volume-pivot-group">
                    <td
                      v-for="(c, j) in columns"
                      :key="c"
                      class="py-2 font-bold"
                      :class="[metricOrder.includes(c) ? 'px-4 text-right tabular-nums text-slate-900' : 'pr-4 text-brand-900', j === 0 ? 'whitespace-nowrap' : '']"
                      :style="j === 0 ? { paddingLeft: `${1 + e.level * 1.25}rem` } : undefined"
                    >
                      <template v-if="j === 0">{{ groupLabel(e) }}</template>
                      <template v-else-if="metricOrder.includes(c) && e.values">{{ formatMetric(c, e.values[c]) }}</template>
                    </td>
                  </tr>
                  <tr v-else data-testid="volume-pivot-row">
                    <td
                      v-for="(c, j) in columns"
                      :key="c"
                      class="py-2"
                      :class="[j === 0 ? 'pr-4' : 'px-4', metricOrder.includes(c) ? 'text-right tabular-nums' : c === 'period_name' ? 'whitespace-nowrap text-slate-700' : 'text-slate-800']"
                      :style="j === 0 ? { paddingLeft: `${1 + e.level * 1.25}rem` } : undefined"
                    >{{ cellOf(c, e.row) }}</td>
                  </tr>
                </template>
              </tbody>
              <tfoot v-if="result && applied.groupBy.length && result.total" class="bg-slate-50 font-semibold">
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
        <div v-if="result && applied.groupBy.length && result.total > result.pageSize" class="flex items-center justify-between gap-3 border-t border-slate-100 px-5 py-3 text-sm">
          <span class="text-slate-500">{{ t('volume.pageInfo', { page, pages, total: formatNumber(result.total) }) }}</span>
          <div class="flex gap-2">
            <button type="button" class="btn btn-secondary btn-sm" :disabled="busy || page <= 1" data-testid="volume-page-prev" @click="goPage(page - 1)">{{ t('common.prev') }}</button>
            <button type="button" class="btn btn-secondary btn-sm" :disabled="busy || page >= pages" data-testid="volume-page-next" @click="goPage(page + 1)">{{ t('common.next') }}</button>
          </div>
        </div>
      </section>
      </template>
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
