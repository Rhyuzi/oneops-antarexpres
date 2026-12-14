import axios from 'axios'

/** Ops SLA Check (migration 023) — API client. */

export const OPS_STATUSES = ['must_deliver', 'can_pending', 'mismatch', 'out_of_range', 'done', 'incomplete', 'not_found'] as const
export type OpsStatus = (typeof OPS_STATUSES)[number]
export type OpsCounts = Partial<Record<OpsStatus, number>>
export type OpsSummary = Record<OpsStatus | 'waiting' | 'total', number>

export interface OpsImport { file_name: string; rows_saved: number; rows_invalid: number; snapshot_date: string | null; created_at: string; imported_by: string | null }
export interface OpsMeta {
  canCheck: boolean
  canImport: boolean
  /** Today in WIB, YYYY-MM-DD. */
  today: string
  wilayah: Array<{ id: number; name: string; dest_code: string | null }>
  hubs: Array<{ id: number; hub: string; wilayah_id: number }>
  lastImport: OpsImport | null
  /** Imported resi currently stored. */
  dataRows: number
}
export interface OpsSession {
  id: number
  name: string
  wilayah: string
  hub: string | null
  /** null = the day of the check. */
  reference_date: string | null
  checked_at: string | null
  created_at: string
  created_by: string | null
  created_by_id: number | null
  items?: number
}
export interface OpsItem {
  id: number
  resi: string
  status: OpsStatus | 'waiting'
  reason: 'wilayah' | 'hub' | 'late' | 'early' | 'no_sla' | 'no_place' | null
  sla: number | null
  resi_place: string | null
  reference_date: string | null
  perwakilan: string | null
  tujuan_kota: string | null
  tujuan_kecamatan: string | null
  gerai_terakhir: string | null
  last_status: string | null
  final_status: string | null
  due_date: string | null
}
export interface OpsDetail { session: OpsSession; summary: OpsSummary; items: OpsItem[]; total: number }
export interface OpsImportResult { fileName: string; hasData: boolean; total: number; saved: number; invalid: number; snapshotDate: string | null; added: number; finished: number }
export interface OpsCheckResult { referenceDate: string; checked: number; counts: OpsCounts; item: OpsItem | null }

export const getOpsMeta = async (): Promise<OpsMeta> => (await axios.get('/api/ops/meta')).data
export const listOpsSessions = async (): Promise<OpsSession[]> => (await axios.get('/api/ops/sessions')).data.sessions
export const createOpsSession = async (body: { wilayah_id: number; hub_id: number | null; reference_date: string | null }): Promise<OpsSession> =>
  (await axios.post('/api/ops/sessions', body)).data.session
export const deleteOpsSession = async (id: number): Promise<void> => { await axios.delete(`/api/ops/sessions/${id}`) }
export const getOpsSession = async (id: number, params: { page: number; pageSize: number; status?: string; search?: string }): Promise<OpsDetail> =>
  (await axios.get(`/api/ops/sessions/${id}`, { params })).data
export const addOpsResi = async (id: number, resi: string): Promise<{ added: number; duplicates: number; invalid: string[]; keys: string[] }> =>
  (await axios.post(`/api/ops/sessions/${id}/items`, { resi })).data
export const removeOpsItem = async (id: number, itemId: number): Promise<void> => { await axios.delete(`/api/ops/sessions/${id}/items/${itemId}`) }
export const checkOpsSession = async (id: number, keys?: string[]): Promise<OpsCheckResult> =>
  (await axios.post(`/api/ops/sessions/${id}/check`, keys ? { keys } : {})).data
/** Deletes all imported LPB data; lists = also the checking lists (Super Admin: all, others: own). */
export const deleteOpsData = async (lists: boolean): Promise<{ resi: number; lists: number }> =>
  (await axios.delete('/api/ops/data', { params: lists ? { lists: 1 } : {} })).data
/** The file travels as it is (an LPB export is ~27 MB). */
export const importOpsFile = async (file: File, sessionId: number | null): Promise<OpsImportResult> =>
  (await axios.post('/api/ops/import', file, {
    params: sessionId ? { sessionId } : {},
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
  })).data.result
