import axios from 'axios'
import type { UploadPayload as FilePayload } from './loaderApi'

/** Insentif (KPI Subcon → INSENTIF workbook) — API client. */

export type ComponentKey = 'sla' | 'cod' | 'fd' | 'backlog'
export type Scheme = 'sla' | 'kpi'

/** One MATRICS tier: limit (fraction) — null for the last tier ("everything else") — and its FEE. */
export interface MatrixTier { limit: number | null; fee: number }
export interface MinTier { min: number; amount: number }
export interface Matrix {
  components: Record<ComponentKey, { direction: 'higher' | 'lower'; tiers: MatrixTier[] }>
  gateMinSla: number
  slaScheme: MinTier[]
  cod: { minRate: number; amount: number }
  district: MinTier[]
  notes: string[]
}

export interface Coordinator {
  id?: number
  name: string
  tier1_min: number
  tier1_amount: number
  tier2_min: number
  tier2_amount: number
  hub_ids: number[]
}

export interface IncentiveSettings {
  canManage: boolean
  canExport: boolean
  matrix: Matrix
  defaults: Matrix
  areas: Array<{ wilayah_id: number; name: string; dest_code: string | null; scheme: Scheme }>
  hubs: Array<{ id: number; hub: string; analytic_code: string | null; dest_code: string | null; wilayah_id: number | null; wilayah: string | null }>
  coordinators: Coordinator[]
  asscordHubIds: number[]
}

export interface ComponentResult { value: number | null; tier: number; weight: number; fee: number }
export interface GeraiResult {
  hubId: number
  name: string
  code: string | null
  granular: string
  metrics: Record<ComponentKey, number | null>
  kpi: Record<ComponentKey, ComponentResult> & { gated: boolean; totalWeight: number; totalFee: number }
  coord: number
  asscord: number
  cod: number
}
export interface AreaResult {
  wilayahId: number
  area: string
  destCode: string
  scheme: Scheme
  avgSla: number | null
  avgCod: number | null
  coord: number
  asscord: number
  cod: number
  gerai: GeraiResult[]
}
export interface IncentiveResult {
  period: string
  sheetName: string
  rawRows: number
  areas: AreaResult[]
  breakdowns: Array<{ area: string; destCode: string; sheetName: string; gerai: GeraiResult[] }>
  district: Array<{ id: number; name: string; avgSla: number | null; total: number; gerai: Array<{ hubId: number; name: string; sla: number; amount: number }> }>
  totals: { gerai: number; coord: number; asscord: number; cod: number; district: number; all: number; avgSla: number | null; avgCod: number | null; districtAvgSla: number | null }
  skipped: Array<{ granular: string; rows: number[]; reason: 'unknown_gerai' | 'not_last_mile' | 'no_wilayah' | 'no_sla'; hubType?: string | null; destCode?: string | null }>
  warnings: Array<{ type: 'area_mismatch' | 'aggregated' | 'coordinator_gerai_missing'; granular?: string; fileArea?: string; dbArea?: string; rows?: number; coordinator?: string; count?: number }>
}

export interface ImportProposal {
  coordinators: Coordinator[]
  asscordHubIds: number[]
  areas: Array<{ wilayah_id: number; scheme: Scheme }>
  unknownGerai: string[]
}

export async function getIncentiveSettings(): Promise<IncentiveSettings> {
  return (await axios.get('/api/incentive/settings')).data
}
export async function saveIncentiveSettings(body: {
  matrix: Matrix
  areas: Array<{ wilayah_id: number; scheme: Scheme }>
  coordinators: Coordinator[]
  asscordHubIds: number[]
}): Promise<IncentiveSettings> {
  return (await axios.put('/api/incentive/settings', body)).data
}
export async function importIncentiveSettings(file: FilePayload): Promise<ImportProposal> {
  return (await axios.post('/api/incentive/settings/import', { file })).data.proposal
}
export async function calculateIncentive(file: FilePayload, period: string): Promise<{ result: IncentiveResult; fileName: string }> {
  return (await axios.post('/api/incentive/calculate', { file, period })).data
}

/** Builds the workbook on the server and saves it. Error bodies (Blob) surface their JSON message. */
export async function exportIncentive(file: FilePayload, period: string, fileName: string): Promise<void> {
  try {
    const resp = await axios.post('/api/incentive/export', { file, period }, { responseType: 'blob' })
    const url = URL.createObjectURL(resp.data as Blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  } catch (err) {
    const e = err as { response?: { data?: unknown } }
    if (e.response?.data instanceof Blob) {
      try {
        const message = (JSON.parse(await e.response.data.text()) as { message?: string }).message
        if (message) throw Object.assign(new Error(message), { response: { data: { message } } })
      } catch (inner) {
        if (inner instanceof Error && 'response' in inner) throw inner
      }
    }
    throw err
  }
}

const rp = new Intl.NumberFormat('id-ID')
/** "Rp 1.500.000" / "-" for 0 (same as the sheet's accounting format). */
export function rupiah(v: number | null | undefined): string {
  if (!v) return '-'
  return `Rp ${rp.format(v)}`
}
/** 0.9865 → "98,65%" (locale-aware, 2 decimals like the sheet). */
export function percent(v: number | null | undefined, locale = 'id-ID'): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-'
  return new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v)
}
