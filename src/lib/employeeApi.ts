import axios from 'axios'
import type { UploadPayload as FilePayload } from './loaderApi'

/** Data Karyawan (migration 020) — API client. */

export interface EmployeeDepartment { id: number; name: string; employees: number }
export interface EmployeeBranch {
  id: number
  name: string
  hub_id: number
  hub: string
  hub_type: string | null
  wilayah_id: number
  wilayah: string
  employees: number
  departments: EmployeeDepartment[]
}
export interface EmployeeMeta {
  canCreate: boolean
  canEdit: boolean
  canDelete: boolean
  canViewDetail: boolean
  canHold: boolean
  canPaymentRecap: boolean
  canManageMaster: boolean
  wilayah: Array<{ id: number; name: string; dest_code: string | null }>
  /** Every gerai/HUB of Master Data; wilayah_id = the wilayah of its DEST CODE (null = none). */
  hubs: Array<{ id: number; hub: string; hub_type: string | null; dest_code: string | null; wilayah_id: number | null }>
  branches: EmployeeBranch[]
}
export interface Employee {
  id: number
  nik: string
  name: string
  source: 'manual' | 'bulk'
  created_at: string
  branch_id: number
  branch: string
  department_id: number
  department: string
  hub_id: number
  hub: string
  wilayah_id: number
  wilayah: string
  created_by: string | null
  /** Self-service detail form (migration 021). */
  detail_status: 'empty' | 'filled' | 'reopened'
  detail_submitted_at: string | null
  /** Active Hold Pembayaran (migration 022); null = not held. */
  hold_id: number | null
  hold_category: HoldCategory | null
  hold_reason: string | null
  hold_at: string | null
  hold_by: string | null
}
export interface DetailSummary { total: number; filled: number; reopened: number; empty: number; held: number }

export type RowErrorCode =
  | 'NIK_REQUIRED' | 'NIK_INVALID' | 'NIK_DUPLICATE_FILE' | 'NIK_EXISTS'
  | 'NAME_REQUIRED' | 'NAME_TOO_LONG'
  | 'BRANCH_REQUIRED' | 'BRANCH_TOO_LONG' | 'BRANCH_UNMATCHED' | 'BRANCH_AMBIGUOUS' | 'BRANCH_NO_WILAYAH' | 'BRANCH_NOT_REGISTERED'
  | 'DEPARTMENT_REQUIRED' | 'DEPARTMENT_TOO_LONG' | 'DEPARTMENT_UNKNOWN'
export interface RowError { code: RowErrorCode; params?: Record<string, string | number> }
export interface BulkRow {
  row: number
  nik: string
  name: string
  branch: string
  department: string
  hub: string | null
  wilayah: string | null
  status: 'valid' | 'invalid'
  errors: RowError[]
  newBranch: boolean
  newDepartment: boolean
}
export interface BulkSummary {
  total: number
  valid: number
  invalid: number
  newBranches: Array<{ name: string; hub: string; wilayah: string; rows: number }>
  newDepartments: Array<{ branch: string; name: string; rows: number }>
}
export interface BulkPreview { sheetName: string; headerRow: number; summary: BulkSummary; rows: BulkRow[] }
export interface BulkResult {
  inserted: number
  createdBranches: Array<{ name: string; hub: string; wilayah: string }>
  createdDepartments: Array<{ branch: string; name: string }>
  sheetName: string
  summary: BulkSummary
  /** Rows that were NOT saved, with their reasons. */
  rows: BulkRow[]
}

export async function getEmployeeMeta(): Promise<EmployeeMeta> {
  return (await axios.get('/api/employees/meta')).data
}
export async function listEmployees(params: { page: number; pageSize: number; search?: string; wilayahId?: string; branchId?: string; departmentId?: string; detailStatus?: string; hold?: string }): Promise<{ rows: Employee[]; total: number; detailSummary: DetailSummary }> {
  return (await axios.get('/api/employees', { params })).data
}
export interface EmployeeInput { nik: string; name: string; branch_id: number; department_id: number }
export async function createEmployee(body: EmployeeInput): Promise<Employee> {
  return (await axios.post('/api/employees', body)).data.employee
}
export async function updateEmployee(id: number, body: EmployeeInput): Promise<Employee> {
  return (await axios.put(`/api/employees/${id}`, body)).data.employee
}
export async function deleteEmployee(id: number): Promise<void> {
  await axios.delete(`/api/employees/${id}`)
}
export async function previewBulk(file: FilePayload, createMissing: boolean): Promise<BulkPreview> {
  return (await axios.post('/api/employees/bulk/preview', { file, createMissing })).data.preview
}
export async function commitBulk(file: FilePayload, createMissing: boolean): Promise<BulkResult> {
  return (await axios.post('/api/employees/bulk/commit', { file, createMissing })).data.result
}
export async function saveBranch(body: { name: string; hub_id: number; wilayah_id: number | null }, id?: number): Promise<void> {
  if (id) await axios.put(`/api/employees/branches/${id}`, body)
  else await axios.post('/api/employees/branches', body)
}
export async function deleteBranch(id: number): Promise<void> {
  await axios.delete(`/api/employees/branches/${id}`)
}
export async function addDepartment(branchId: number, name: string): Promise<void> {
  await axios.post(`/api/employees/branches/${branchId}/departments`, { name })
}
export async function deleteDepartment(id: number): Promise<void> {
  await axios.delete(`/api/employees/departments/${id}`)
}

/** CSV of rows that were not saved — Finance columns + the reason, so the file can be fixed and uploaded again. */
export function invalidRowsCsv(rows: BulkRow[], reason: (r: BulkRow) => string): string {
  const esc = (v: string | number): string => {
    const s = String(v ?? '')
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [['NO', 'NO INDUK KARYAWAN', 'NAMA KARYAWAN', 'NAMA CABANG', 'NAMA DEPARTEMEN', 'ALASAN'].join(',')]
  rows.forEach((r, i) => lines.push([i + 1, r.nik, r.name, r.branch, r.department, reason(r)].map(esc).join(',')))
  return '﻿' + lines.join('\r\n') + '\r\n'
}

// --- Hold Pembayaran (migration 022) -----------------------------------------------------------

export const HOLD_CATEGORIES = ['fraud', 'operational', 'finance', 'other'] as const
export type HoldCategory = (typeof HOLD_CATEGORIES)[number]
export interface HoldRecord {
  id: number
  category: HoldCategory
  reason: string
  held_at: string
  held_by: string | null
  released_at: string | null
  released_by: string | null
  release_note: string | null
}
export interface HoldInfo { canHold: boolean; employee: { id: number; nik: string; name: string }; active: HoldRecord | null; history: HoldRecord[] }

export async function getPaymentHold(id: number): Promise<HoldInfo> {
  return (await axios.get(`/api/employees/${id}/payment-hold`)).data
}
export async function placePaymentHold(id: number, body: { category: string; reason: string }): Promise<void> {
  await axios.post(`/api/employees/${id}/payment-hold`, body)
}
export async function releasePaymentHold(id: number, note: string): Promise<void> {
  await axios.post(`/api/employees/${id}/payment-hold/release`, { note })
}

export interface PaymentRecap {
  summary: { total: number; payable: number; held: number; incomplete: number }
  payable: Array<{ id: number; nik: string; name: string; branch: string; department: string; wilayah: string; bank: string; no_rekening: string }>
  held: Array<{ id: number; nik: string; name: string; branch: string; department: string; wilayah: string; category: HoldCategory; reason: string; held_at: string; held_by: string | null }>
  incomplete: Array<{ id: number; nik: string; name: string; branch: string; department: string; wilayah: string; reason: 'no_detail' | 'reopened' }>
}
export async function getPaymentRecap(params: { wilayahId?: string; branchId?: string }): Promise<PaymentRecap> {
  return (await axios.get('/api/employees/payment-recap', { params })).data
}
/** Downloads the recap workbook (Siap Dibayar / HOLD (Tertahan) / Belum Lengkap). */
export async function downloadPaymentRecap(params: { wilayahId?: string; branchId?: string }): Promise<void> {
  const resp = await axios.get('/api/employees/payment-recap', { params: { ...params, format: 'xlsx' }, responseType: 'blob' })
  const disposition = String(resp.headers['content-disposition'] || '')
  const name = decodeURIComponent((disposition.match(/filename\*=UTF-8''([^;]+)/) || [])[1] || 'Rekap Pembayaran Karyawan.xlsx')
  const url = URL.createObjectURL(resp.data as Blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
