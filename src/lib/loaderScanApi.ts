/** 3PL Loader → Scan resi API client (server/routes/loaderScan.js). */
import axios from 'axios'
import { planHistoryDelete, type ScanScope, type WilayahScanOption } from './loaderScan'

export type ScanStatusFilter = 'all' | 'processed' | 'unprocessed'
export interface ScanCounts { total: number; processed: number; unprocessed: number; rescanned: number }
export interface ScanBatch {
  id: number
  wilayahId: number
  kotaId: number
  wilayah: string
  cabang: string
  date: string
  status: 'open' | 'closed'
  createdBy: string | null
  createdAt: string | null
  closedBy: string | null
  closedAt: string | null
  counts: ScanCounts
}
export interface ScanResult {
  resi: string
  status: 'ok' | 'duplicate' | 'invalid'
  /** Already processed in the Loader Kodepos (template with this resi). */
  processed?: boolean
  processedAt?: string | null
  firstScannedAt?: string | null
  firstScannedBy?: string | null
  scanCount?: number
}
export interface ScanItem {
  id: number
  resi: string
  state: 'processed' | 'unprocessed'
  scannedAt: string | null
  scannedBy: string | null
  scanCount: number
  processedAt: string | null
  processedBy: string | null
  processedTemplate: string | null
}
export interface ScanContext { wilayahId: number; kotaId: number; date: string }

export interface ScanOptions { wilayah: WilayahScanOption[]; scope: ScanScope; today: string }
export async function getScanOptions(): Promise<ScanOptions> {
  const d = (await axios.get('/api/loader-scan/options')).data
  return { wilayah: d.wilayah, scope: d.scope ?? { mode: 'all' }, today: d.today }
}
/** Recorded cabang voices: branchKey → URL (server/loader/scanSounds.js). */
export async function getBranchSounds(): Promise<Record<string, string>> {
  const d = (await axios.get('/api/loader-scan/sounds')).data
  return d && d.sounds && typeof d.sounds === 'object' ? d.sounds : {}
}
export async function getScanBatch(ctx: ScanContext): Promise<{ date: string; batch: ScanBatch | null }> {
  return (await axios.get('/api/loader-scan/batch', { params: ctx })).data
}
export async function sendScans(ctx: ScanContext, resi: string[]): Promise<{ batch: ScanBatch; results: ScanResult[] }> {
  return (await axios.post('/api/loader-scan/scan', { ...ctx, resi })).data
}
export async function setBatchClosed(batchId: number, closed: boolean): Promise<{ batch: ScanBatch }> {
  return (await axios.post(`/api/loader-scan/batches/${batchId}/${closed ? 'close' : 'reopen'}`)).data
}
export async function listScanItems(
  batchId: number,
  params: { status: ScanStatusFilter; q?: string; page?: number; pageSize?: number }
): Promise<{ batch: ScanBatch; total: number; page: number; pageSize: number; items: ScanItem[] }> {
  return (await axios.get(`/api/loader-scan/batches/${batchId}/items`, { params })).data
}

/** Excel in the TEMPLATE 3PL format; the server names the file. */
export async function exportScan(batchId: number, status: ScanStatusFilter): Promise<void> {
  await downloadXlsx(`/api/loader-scan/batches/${batchId}/export`, { status }, `3PL-${batchId}.xlsx`)
}

async function downloadXlsx(url: string, params: Record<string, unknown>, fallbackName: string): Promise<void> {
  let resp
  try {
    resp = await axios.get(url, { params, responseType: 'blob' })
  } catch (err) {
    const e = err as { response?: { data?: unknown } }
    if (e.response?.data instanceof Blob) {
      const message = await e.response.data.text().then((t) => (JSON.parse(t) as { message?: string }).message).catch(() => undefined)
      if (message) throw Object.assign(new Error(message), { response: { data: { message } } })
    }
    throw err
  }
  const cd = String(resp.headers['content-disposition'] || '')
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)
  const filename = star ? decodeURIComponent(star[1]) : fallbackName
  const href = URL.createObjectURL(resp.data as Blob)
  const a = document.createElement('a')
  a.href = href
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(href), 10_000)
}

// -- history (scan_resi.history) ---------------------------------------------------------
export type ScanHistoryStatus = 'all' | 'processed' | 'unprocessed' | 'rescanned'
export interface ScanHistoryQuery {
  dateFrom: string
  dateTo: string
  wilayahId?: number | null
  kotaId?: number | null
  status: ScanHistoryStatus
  q?: string
}
export interface ScanHistorySummary { total: number; processed: number; unprocessed: number; rescanned: number; batches: number }
export interface ScanHistoryItem extends ScanItem {
  date: string
  batchId: number
  batchStatus: 'open' | 'closed'
  wilayah: string
  cabang: string
}
export interface ScanHistoryPage {
  today: string
  summary: ScanHistorySummary
  total: number
  page: number
  pageSize: number
  items: ScanHistoryItem[]
}
/** Query params without empty filters. */
export function historyParams(q: ScanHistoryQuery): Record<string, string | number> {
  const out: Record<string, string | number> = { dateFrom: q.dateFrom, dateTo: q.dateTo, status: q.status }
  if (q.wilayahId) out.wilayahId = q.wilayahId
  if (q.kotaId) out.kotaId = q.kotaId
  if (q.q && q.q.trim()) out.q = q.q.trim()
  return out
}
export async function getScanHistory(q: ScanHistoryQuery, page = 1, pageSize = 50): Promise<ScanHistoryPage> {
  return (await axios.get('/api/loader-scan/history', { params: { ...historyParams(q), page, pageSize } })).data
}
/** Excel (TEMPLATE 3PL) of the whole filtered history; the server names the file. */
export async function exportScanHistory(q: ScanHistoryQuery): Promise<void> {
  await downloadXlsx('/api/loader-scan/history/export', historyParams(q), '3PL-riwayat.xlsx')
}
/** Remove ALREADY processed resi from the scan list (all of them when itemIds is left out). */
export async function deleteProcessedItems(batchId: number, itemIds?: number[]): Promise<{ deleted: number; skipped: number; batch: ScanBatch }> {
  return (await axios.post(`/api/loader-scan/batches/${batchId}/delete-processed`, itemIds ? { itemIds } : {})).data
}
/** Remove NOT processed resi (wrong scans) from the scan list (all of them when itemIds is left out). */
export async function deleteUnprocessedItems(batchId: number, itemIds?: number[]): Promise<{ deleted: number; skipped: number; batch: ScanBatch }> {
  return (await axios.post(`/api/loader-scan/batches/${batchId}/delete-unprocessed`, itemIds ? { itemIds } : {})).data
}

/**
 * "Hapus semua" of the history: every resi matching the filter (all pages);
 * the server keeps only the kinds the caller may delete and writes one audit entry.
 */
export async function deleteScanHistory(q: ScanHistoryQuery): Promise<{ deleted: number; processed: number; unprocessed: number; skipped: number; batches: number }> {
  return (await axios.post('/api/loader-scan/history/delete', historyParams(q))).data
}

/**
 * Delete chosen history rows (any batch / date): one existing per-batch
 * delete request per batch + kind (lib/loaderScan.ts planHistoryDelete).
 * deleted / skipped are summed; a refused batch (403 scope, …) throws after
 * the earlier ones went through, so the caller reloads in every case.
 */
export async function deleteHistoryItems(
  rows: ReadonlyArray<{ id: number; batchId: number; state: 'processed' | 'unprocessed' }>,
  can: { processed: boolean; unprocessed: boolean }
): Promise<{ deleted: number; skipped: number }> {
  const plan = planHistoryDelete(rows, can)
  let deleted = 0
  let skipped = plan.skipped
  for (const c of plan.calls) {
    const r = c.kind === 'processed' ? await deleteProcessedItems(c.batchId, c.itemIds) : await deleteUnprocessedItems(c.batchId, c.itemIds)
    deleted += r.deleted
    skipped += r.skipped
  }
  return { deleted, skipped }
}
