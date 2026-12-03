import axios from 'axios'
import type { FilePayload } from './loaderApi'

/**
 * Self-service detail karyawan (migration 021).
 * Public (no login): /api/public/employee-detail/* — search, verify (NIK), submit.
 * Admin: /api/employees/:id/detail, /documents/:kind, /detail/reopen.
 */

export type DetailStatus = 'empty' | 'filled' | 'reopened'
export type DetailField =
  | 'alamat' | 'kecamatan' | 'kabupaten' | 'email' | 'nomor_wa' | 'status_perkawinan'
  | 'jumlah_tanggungan' | 'bank' | 'no_rekening' | 'foto_ktp' | 'foto_kk'
export const STATUS_PERKAWINAN = ['belum_kawin', 'kawin', 'cerai_hidup', 'cerai_mati'] as const
export const BANK_ACCOUNT_LENGTH: Record<'BCA' | 'BRI', number> = { BCA: 10, BRI: 15 }

export interface SearchResult { id: number; name: string; branch: string; nikMasked: string; status: DetailStatus }
export interface VerifiedEmployee {
  /** null once the details were submitted (form locked until an admin reopens it). */
  token: string | null
  employee: { name: string; nikMasked: string; branch: string; department: string; hub: string; wilayah: string }
  status: DetailStatus
  submittedAt: string | null
}
export interface DetailForm {
  alamat: string
  kecamatan: string
  kabupaten: string
  email: string
  nomor_wa: string
  status_perkawinan: string
  jumlah_tanggungan: string
  bank: '' | 'BCA' | 'BRI'
  no_rekening: string
}

export async function searchEmployees(q: string): Promise<SearchResult[]> {
  return (await axios.post('/api/public/employee-detail/search', { q })).data.results
}
export async function verifyEmployee(id: number, nik: string): Promise<VerifiedEmployee> {
  return (await axios.post('/api/public/employee-detail/verify', { id, nik })).data
}
export async function submitDetail(token: string, form: DetailForm, fotoKtp: FilePayload, fotoKk: FilePayload): Promise<{ folder: string; resubmitted: boolean }> {
  return (await axios.post('/api/public/employee-detail/submit', { ...form, foto_ktp: fotoKtp, foto_kk: fotoKk }, { headers: { 'X-Employee-Form-Token': token } })).data
}

export interface AdminDetail {
  canReopen: boolean
  employee: { id: number; nik: string; name: string }
  status: DetailStatus
  detail: null | {
    alamat: string; kecamatan: string; kabupaten: string; email: string; nomor_wa: string
    status_perkawinan: string; jumlah_tanggungan: number; bank: string; no_rekening: string
    submitted_at: string; submit_count: number; reopened_at: string | null; reopened_by: string | null
  }
  folder: { id: number; name: string; path: string } | null
  documents: { ktp: { id: number; fileName: string; mime: string } | null; kk: { id: number; fileName: string; mime: string } | null }
}
export async function getEmployeeDetail(id: number): Promise<AdminDetail> {
  return (await axios.get(`/api/employees/${id}/detail`)).data
}
export async function getDocumentUrl(id: number, kind: 'ktp' | 'kk'): Promise<string> {
  return (await axios.get(`/api/employees/${id}/documents/${kind}`)).data.url
}
export async function reopenDetail(id: number): Promise<void> {
  await axios.post(`/api/employees/${id}/detail/reopen`)
}

const MAX_SIDE = 2000
const COMPRESS_ABOVE = 1024 * 1024 // reduce photos above 1 MB so they fit the 2 MB limit

/**
 * Phone photos are often 3–8 MB: JPEG / PNG / WEBP larger than 1 MB are
 * scaled to ≤ 2000 px and re-encoded as JPEG (quality 0.85) in the browser.
 * PDF / HEIC (not decodable by every browser) and small images are sent as is.
 */
export async function photoToPayload(file: File): Promise<FilePayload> {
  const raw = (): Promise<FilePayload> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve({ name: file.name, data: String(reader.result).replace(/^data:[^,]*,/, '') })
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file)
    })
  if (file.size <= COMPRESS_ABOVE || !/^image\/(jpeg|png|webp)$/.test(file.type)) return raw()
  try {
    const url = URL.createObjectURL(file)
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = () => reject(new Error('decode'))
      i.src = url
    })
    URL.revokeObjectURL(url)
    const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return raw()
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85)
    return { name: file.name.replace(/\.[^.]+$/, '') + '.jpg', data: dataUrl.replace(/^data:[^,]*,/, '') }
  } catch {
    return raw()
  }
}
