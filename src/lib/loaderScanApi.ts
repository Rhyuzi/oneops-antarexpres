/** 3PL Loader → Scan resi API client (server/routes/loaderScan.js). */
import axios from 'axios'
import type { ScanScope, WilayahScanOption } from './loaderScan'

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
  let resp
  try {
    resp = await axios.get(`/api/loader-scan/batches/${batchId}/export`, { params: { status }, responseType: 'blob' })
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
  const filename = star ? decodeURIComponent(star[1]) : `3PL-${batchId}.xlsx`
  const url = URL.createObjectURL(resp.data as Blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
/** Remove ALREADY processed resi from the scan list (all of them when itemIds is left out). */
export async function deleteProcessedItems(batchId: number, itemIds?: number[]): Promise<{ deleted: number; skipped: number; batch: ScanBatch }> {
  return (await axios.post(`/api/loader-scan/batches/${batchId}/delete-processed`, itemIds ? { itemIds } : {})).data
}
/** Remove NOT processed resi (wrong scans) from the scan list (all of them when itemIds is left out). */
export async function deleteUnprocessedItems(batchId: number, itemIds?: number[]): Promise<{ deleted: number; skipped: number; batch: ScanBatch }> {
  return (await axios.post(`/api/loader-scan/batches/${batchId}/delete-unprocessed`, itemIds ? { itemIds } : {})).data
}
