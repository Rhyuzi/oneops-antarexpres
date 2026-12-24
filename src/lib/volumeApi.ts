/**
 * Volume, Tier & Custom Data Analyzer API client (server/routes/volume.js).
 * Uses the normal AX Core session only (axios defaults) — never the SiCepat
 * rechecker tokens. The browser only ever receives aggregated data.
 */
import axios from 'axios'
import { queryParams, type ChartType, type DateBasis, type JobStatus, type MetricKind, type PivotQuery, type Tier } from './volume'

export interface VolumeScope { mode: 'all' | 'missing' | 'scoped'; wilayahId?: number; wilayahName?: string | null }
export interface VolumeMetric { key: string; kind: MetricKind; tier?: Tier; bucket?: boolean }
export interface VolumeOptions {
  scope: VolumeScope
  wilayah: Array<{ id: number; name: string; destCode: string | null }>
  dimensions: Array<{ key: string; header: string }>
  metrics: VolumeMetric[]
  tiers: Tier[]
  tiersDefault: boolean
  defaultMetrics: string[]
  presets: Array<{ key: string; groupBy: string[]; metrics: string[]; charts: ChartType[] }>
  limits: { maxUploadMb: number; exportMaxRows: number; pdfMaxRows: number; maxTiers: number; concurrency: number }
}
export interface VolumeSnapshot {
  id: number
  wilayahId: number
  wilayah: string
  period: string
  fileName: string | null
  dateBasis: DateBasis | null
  total: number
  /** tier bucket key (tier:<id>, t_invalid, t_unmatched) → shipment rows */
  tiers: Record<string, number>
  dateMin: string | null
  dateMax: string | null
  updatedAt: string | null
  uploadedBy: string | null
}
export interface VolumeJob {
  id: string
  status: JobStatus
  fileName: string
  fileSize: number
  wilayahId: number | null
  wilayah: string | null
  dateBasis: DateBasis | null
  progress: number
  rowsRead: number
  position: number
  summary: null | {
    counts?: { rows: number; blank: number; duplicate: number; noDate: number; invalid: number; lossyResi?: number }
    periods?: Array<{ period: string; rows: number; invalid: number; dateMin: string; dateMax: string; groups: number }>
    replaced?: Array<{ period: string; rows: number; fileName?: string | null }>
  }
  error: null | { code: string; message: string }
  createdAt: string | null
  finishedAt: string | null
  mine: boolean
  user?: string | null
}
export type PivotRow = Record<string, string | number | null>
/**
 * A line of the pivot laid out by the server's group tree (server/volume/tree.js):
 * a group row (its field value once + the subtotals of its block; null values =
 * a parent repeated at the top of a page) or a row, indented by level.
 */
export type PivotEntry =
  | { type: 'group'; level: number; dim: string; value: string; values: PivotRow | null; continued: boolean }
  | { type: 'row'; level: number; row: PivotRow }
export interface PivotResult { rows: PivotRow[]; entries: PivotEntry[]; total: number; totals: PivotRow; page: number; pageSize: number }
export interface VolumePreset { id: number; name: string; shared: boolean; owner: string | null; mine: boolean; groupBy: string[]; metrics: string[]; filters: Record<string, string[]>; charts: ChartType[] }
export interface TierState { tiers: Tier[]; isDefault: boolean; updatedAt: string | null; canManage: boolean }
export interface ChartData {
  tiers: Tier[]
  metrics: string[]
  byPeriod: PivotRow[]
  byCategory: null | { dim: string; rows: PivotRow[]; other: PivotRow | null; groups: number }
  totals: PivotRow
  /** Every wilayah + Periode chosen: rows per wilayah × month (per-wilayah charts), else null. */
  byWilayah: PivotRow[] | null
  /** Two fields other than Periode / Berat: rows per field 1 × field 2 (tooMany = more combinations than charted). */
  byCross: null | { dims: string[]; rows: PivotRow[]; tooMany: boolean }
  /** Berat chosen: resi per 1 kg bucket (to = null → "> 30") + invalid weight. */
  byBerat: null | { bins: Array<{ key: string; from: number; to: number | null; grand_total: number }>; invalid: number }
}
/** A chart rasterized in the browser for the export (base64, no data: prefix). */
export interface ChartImage { title: string; png?: string; jpeg?: string; section?: 'collective' | 'wilayah'; group?: string }
export type ExportFormat = 'xlsx' | 'pdf' | 'csv'

export async function getVolumeOptions(): Promise<VolumeOptions> {
  return (await axios.get('/api/volume/options')).data
}
export async function getTiers(): Promise<TierState> {
  const d = (await axios.get('/api/volume/tiers')).data
  return { tiers: d.tiers, isDefault: d.isDefault, updatedAt: d.updatedAt, canManage: d.canManage }
}
export async function saveTiers(tiers: string[]): Promise<Tier[]> {
  return (await axios.put('/api/volume/tiers', { tiers })).data.tiers
}
export interface SnapshotPage { snapshots: VolumeSnapshot[]; total: number; page: number; pageSize: number }
/** One page of the monthly tier breakdown (newest month first). */
export type SnapshotSort = 'period' | 'wilayah' | 'total'
export async function getSnapshots(params: { wilayahId?: number | null; periodFrom?: string; periodTo?: string; page?: number; pageSize?: number; sort?: SnapshotSort; dir?: 'asc' | 'desc' }): Promise<SnapshotPage> {
  const p: Record<string, string | number> = {}
  if (params.wilayahId) p.wilayahId = params.wilayahId
  if (params.periodFrom) p.periodFrom = params.periodFrom
  if (params.periodTo) p.periodTo = params.periodTo
  if (params.page) p.page = params.page
  if (params.pageSize) p.pageSize = params.pageSize
  if (params.sort) p.sort = params.sort
  if (params.dir) p.dir = params.dir
  const d = (await axios.get('/api/volume/snapshots', { params: p })).data
  return { snapshots: d.snapshots, total: d.total, page: d.page, pageSize: d.pageSize }
}
export async function getPivot(q: PivotQuery): Promise<PivotResult> {
  const d = (await axios.get('/api/volume/summary', { params: queryParams(q) })).data
  return { rows: d.rows, entries: d.entries || (d.rows || []).map((row: PivotRow) => ({ type: 'row', level: 0, row })), total: d.total, totals: d.totals, page: d.page, pageSize: d.pageSize }
}
export async function getChart(q: PivotQuery): Promise<ChartData> {
  const d = (await axios.get('/api/volume/chart', { params: queryParams(q) })).data
  return { tiers: d.tiers, metrics: d.metrics, byPeriod: d.byPeriod, byCategory: d.byCategory, totals: d.totals, byWilayah: d.byWilayah || null, byCross: d.byCross || null, byBerat: d.byBerat || null }
}
export async function getFieldValues(q: PivotQuery, dim: string, search = ''): Promise<Array<{ value: string; rows: number }>> {
  return (await axios.get('/api/volume/values', { params: { ...queryParams(q), dim, q: search } })).data.values
}

/** Raw body upload (no base64, no JSON): the server streams it to a temp file. */
export async function uploadLpb(
  file: File,
  opts: { wilayahId: number; dateBasis: DateBasis },
  onProgress?: (pct: number) => void
): Promise<VolumeJob> {
  const d = (
    await axios.post('/api/volume/uploads', file, {
      params: { wilayahId: opts.wilayahId, dateBasis: opts.dateBasis, fileName: file.name },
      headers: { 'Content-Type': 'application/octet-stream' },
      onUploadProgress: (e) => onProgress && e.total && onProgress(Math.round((e.loaded / e.total) * 100)),
      timeout: 0,
    })
  ).data
  return d.job
}
/** LPB kept in Data Warrior: the server checks access / format / size and streams it from storage. */
export async function uploadLpbFromDataWarrior(fileId: number, opts: { wilayahId: number; dateBasis: DateBasis }): Promise<VolumeJob> {
  return (await axios.post('/api/volume/uploads/data-warrior', { fileId, wilayahId: opts.wilayahId, dateBasis: opts.dateBasis }, { timeout: 0 })).data.job
}
export async function listJobs(): Promise<VolumeJob[]> {
  return (await axios.get('/api/volume/jobs')).data.jobs
}

export async function listPresets(): Promise<VolumePreset[]> {
  return (await axios.get('/api/volume/presets')).data.presets
}
export async function savePreset(p: { name: string; groupBy: string[]; metrics: string[]; filters: Record<string, string[]>; charts: ChartType[]; shared: boolean }): Promise<VolumePreset> {
  return (await axios.post('/api/volume/presets', p)).data.preset
}
export async function deletePreset(id: number): Promise<void> {
  await axios.delete(`/api/volume/presets/${id}`)
}

/**
 * Aggregated export (chosen fields / metrics / months) with the chart images
 * (xlsx: PNG on a "Diagram" sheet, pdf: JPEG in the report); the server names the file.
 */
export async function exportPivot(q: PivotQuery, format: ExportFormat, lang: string, charts: ChartImage[] = []): Promise<void> {
  let resp
  try {
    resp = await axios.post(
      '/api/volume/export',
      { ...q, page: undefined, pageSize: undefined, format, lang, charts: format === 'csv' ? undefined : charts },
      { responseType: 'blob', timeout: 0 }
    )
  } catch (err) {
    const e = err as { response?: { data?: unknown } }
    const data = e.response && e.response.data
    if (data instanceof Blob) {
      try {
        const parsed = JSON.parse(await data.text())
        if (e.response) e.response.data = parsed
      } catch {
        /* keep the original error */
      }
    }
    throw err
  }
  const cd = String(resp.headers['content-disposition'] || '')
  const m = /filename="([^"]+)"/.exec(cd)
  const name = m ? m[1] : `AXCore-Volume.${format}`
  const url = URL.createObjectURL(resp.data as Blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
