/**
 * Upload source: the user's computer or Data Warrior.
 *
 * Every module upload goes through components/upload/* and ends up as a
 * PickedFile. For the request it becomes an UploadPayload:
 *   - local:        { name, data(base64) }  (unchanged — the module's own checks)
 *   - Data Warrior: { name, source: 'data_warrior', fileId }
 * A Data Warrior reference is resolved on the server (folder can_download,
 * extension, size — server/dataWarriorSource.js); the browser never gets a
 * storage URL. Modules that read the spreadsheet in the browser (Number
 * Rechecking) get the bytes through dwFileAsFile() instead.
 */
import axios from 'axios'
import { fileToPayload, type UploadPayload } from './loaderApi'

export type UploadSource = 'local' | 'data_warrior'
export type UploadModule = 'number_rechecking' | 'loader' | 'employee' | 'incentive' | 'master_data' | 'storage' | 'volume'

export interface DwFile {
  id: number
  name: string
  ext: string
  size: number
  updatedAt: string
  folderId: number
  folderPath: string
  uploadedBy: string | null
  /** The format fits the module (its accepted extensions). */
  compatible: boolean
  /** The size is within the module's limit. */
  withinLimit: boolean
}
export interface DwFolderOption { id: number; path: string }
export interface DwListQuery {
  search?: string
  folderId?: number | null
  from?: string
  to?: string
  maxMb?: number | null
  exts: string[]
  compatibleOnly: boolean
  /** The module's size limit (marks files over it). */
  limitMb?: number | null
  sort?: 'updated' | 'name' | 'size'
  page?: number
  pageSize?: number
}
export interface DwListResult { files: DwFile[]; total: number; page: number; pageSize: number; folders: DwFolderOption[] }

export interface PickedFile {
  source: UploadSource
  name: string
  size: number
  /** Local pick. */
  file?: File
  /** Data Warrior pick. */
  dw?: DwFile
}

/** ".xlsx,.xls" → ["xlsx", "xls"]. */
export function extsOf(accept: string): string[] {
  return [...new Set(accept.split(',').map((e) => e.trim().toLowerCase().replace(/^\./, '')).filter((e) => /^[a-z0-9]{1,10}$/.test(e)))]
}
export const extLabel = (exts: string[]): string => exts.map((e) => `.${e}`).join(', ')
export const extOfName = (name: string): string => (/\.([a-z0-9]{1,10})$/i.exec(name)?.[1] || '').toLowerCase()

/** Why a local file cannot be used (null = fine). */
export function localProblem(file: File, exts: string[], maxBytes: number | null): 'type' | 'size' | null {
  if (exts.length && !exts.includes(extOfName(file.name))) return 'type'
  if (maxBytes && file.size > maxBytes) return 'size'
  return null
}

export const pickedLocal = (file: File): PickedFile => ({ source: 'local', name: file.name, size: file.size, file })
export const pickedDw = (dw: DwFile): PickedFile => ({ source: 'data_warrior', name: dw.name, size: dw.size, dw })

/** The request body field of a pick. */
export async function toUploadPayload(p: PickedFile): Promise<UploadPayload> {
  if (p.source === 'data_warrior' && p.dw) return { name: p.dw.name, source: 'data_warrior', fileId: p.dw.id }
  if (!p.file) throw new Error('no file')
  return fileToPayload(p.file)
}

export async function listDwFiles(q: DwListQuery): Promise<DwListResult> {
  const params: Record<string, string | number> = {
    exts: q.exts.join(','),
    compatibleOnly: q.compatibleOnly ? '1' : '0',
    page: q.page || 1,
    pageSize: q.pageSize || 20,
    sort: q.sort || 'updated',
  }
  if (q.search && q.search.trim()) params.search = q.search.trim()
  if (q.folderId) params.folderId = q.folderId
  if (q.from) params.from = q.from
  if (q.to) params.to = q.to
  if (q.maxMb) params.maxMb = q.maxMb
  if (q.limitMb) params.limitMb = q.limitMb
  if (q.sort === 'name') params.dir = 'asc'
  const r = (await axios.get('/api/data-warrior-source/files', { params })).data
  return { files: r.files, total: r.total, page: r.page, pageSize: r.pageSize, folders: r.folders }
}

export interface DwCrumb { id: number; name: string }
export interface DwBrowseFolder { id: number; name: string; updatedAt: string | null; fileCount: number; hasSubfolders: boolean }
export interface DwBrowseResult {
  /** null = Root. canDownload false: the folder only leads to sub-folders. */
  folder: { id: number; name: string; path: string; canDownload: boolean } | null
  breadcrumb: DwCrumb[]
  folders: DwBrowseFolder[]
  files: DwFile[]
  total: number
  page: number
  pageSize: number
}
export interface DwBrowseQuery {
  folderId: number | null
  exts: string[]
  compatibleOnly: boolean
  limitMb?: number | null
  sort?: 'updated' | 'name' | 'size'
  page?: number
  pageSize?: number
}

/** One folder level for the file-manager picker (server-filtered by folder permissions). */
export async function browseDw(q: DwBrowseQuery): Promise<DwBrowseResult> {
  const params: Record<string, string | number> = {
    exts: q.exts.join(','),
    compatibleOnly: q.compatibleOnly ? '1' : '0',
    page: q.page || 1,
    pageSize: q.pageSize || 50,
    sort: q.sort || 'name',
  }
  if (q.folderId) params.folderId = q.folderId
  if (q.limitMb) params.limitMb = q.limitMb
  const r = (await axios.get('/api/data-warrior-source/browse', { params })).data
  return { folder: r.folder, breadcrumb: r.breadcrumb, folders: r.folders, files: r.files, total: r.total, page: r.page, pageSize: r.pageSize }
}

/**
 * The bytes of a Data Warrior file as a File, for modules that read the
 * spreadsheet in the browser. The server checks access, format and size.
 */
export async function dwFileAsFile(dw: DwFile, module: UploadModule, exts: string[], maxMb: number): Promise<File> {
  const resp = await axios.get(`/api/data-warrior-source/files/${dw.id}/content`, {
    params: { module, exts: exts.join(','), maxMb },
    responseType: 'blob',
  })
  const blob = resp.data as Blob
  return new File([blob], dw.name, { type: blob.type || 'application/octet-stream' })
}

/** Error responses of a blob request carry JSON in a Blob: turn it back into data. */
export async function blobErrorToJson(err: unknown): Promise<unknown> {
  const e = err as { response?: { data?: unknown } }
  const data = e?.response?.data
  if (data instanceof Blob) {
    try {
      e.response!.data = JSON.parse(await data.text())
    } catch {
      /* keep the original */
    }
  }
  return err
}
