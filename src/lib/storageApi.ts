import axios from 'axios'
import { formatBytes as formatBytesLocalized, formatDateTime } from '../i18n'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FolderPermissions {
  can_view: boolean
  can_create_folder: boolean
  can_upload: boolean
  can_download: boolean
  can_preview: boolean
  can_rename: boolean
  can_move: boolean
  can_delete: boolean
  can_manage_permissions: boolean
}

export interface StorageFolder {
  id: number
  parent_id: number | null
  name: string
  description: string | null
  created_by: number | null
  updated_by: number | null
  created_at: string
  updated_at: string
  created_by_name: string | null
  child_count: number
  file_count: number
  permissions: FolderPermissions
  /** Delete approval rule: null inherit, 1 required, 0 not required. */
  delete_approval?: number | null
  /** Effective rule (own or inherited): deletes by non-Super Admins need approval. */
  delete_approval_effective?: boolean
}

export interface StorageFile {
  id: number
  folder_id: number
  file_name: string
  original_name: string
  mime_type: string
  file_extension: string
  file_size: number
  storage_provider: string
  bucket_name: string
  object_key: string
  file_url: string | null
  uploaded_by: number | null
  created_at: string
  updated_at: string
  uploaded_by_name: string | null
  folder_name: string | null
  version_count: number
  delete_approval?: number | null
  delete_approval_effective?: boolean
  /** Rights of this file's folder (a search can span folders with different rights). */
  capabilities?: FileCapabilities
  /** "Finance / 2026 / Invoices" — set on search results (files of several folders). */
  folder_path?: string
}

export interface FileVersion {
  id: number
  version_number: number
  object_key: string
  file_size: number
  mime_type: string
  created_at: string
  uploaded_by_name: string | null
}

export interface FileCapabilities {
  can_download: boolean
  can_preview: boolean
  can_rename: boolean
  can_move: boolean
  can_delete: boolean
  can_upload: boolean
  can_view?: boolean
  can_create_folder?: boolean
  can_manage_permissions?: boolean
}

export interface RoleRow {
  id: number
  name: string
  description: string | null
}

export interface PermissionRow {
  role_id: number
  role_name: string
  can_view: boolean
  can_create_folder: boolean
  can_upload: boolean
  can_download: boolean
  can_preview: boolean
  can_rename: boolean
  can_move: boolean
  can_delete: boolean
  can_manage_permissions: boolean
}

export interface AuditLog {
  id: number
  user_id: number | null
  action: string
  entity_type: string
  entity_id: number | null
  metadata: string | null
  ip_address: string | null
  created_at: string
  user_name: string | null
  user_username: string | null
}

export interface UploadProgressItem {
  id: string
  name: string
  size: number
  progress: number
  status: 'uploading' | 'finalizing' | 'done' | 'error'
  error?: string
  /** Above the warning threshold (50 MB): uploaded anyway, flagged in the list. */
  large?: boolean
}

export interface FilesResponse {
  ok: boolean
  files: StorageFile[]
  total: number
  page: number
  pageSize: number
  capabilities: FileCapabilities | null
  /** none = All folders without search (no files); folder = direct files; folder_tree / all = search. */
  scope?: 'none' | 'folder' | 'folder_tree' | 'all'
}

// ---------------------------------------------------------------------------
// API helpers — every call relies on the session cookie for auth
// ---------------------------------------------------------------------------

export async function listFolders(): Promise<StorageFolder[]> {
  const resp = await axios.get('/api/storage/folders')
  return resp.data.folders ?? []
}

export interface CreateFolderPayload {
  name: string
  description?: string
  parentId: number | null
}

export async function createFolder(payload: CreateFolderPayload): Promise<StorageFolder> {
  const resp = await axios.post('/api/storage/folders', payload)
  return resp.data.folder
}

export async function getFolder(id: number): Promise<{ folder: StorageFolder; breadcrumb: Array<{ id: number; name: string }> }> {
  const resp = await axios.get(`/api/storage/folders/${id}`)
  return resp.data
}

export async function updateFolder(
  id: number,
  payload: { name?: string; description?: string; parentId?: number | null }
): Promise<StorageFolder> {
  const resp = await axios.put(`/api/storage/folders/${id}`, payload)
  return resp.data.folder
}

export interface FolderTreeResult {
  /** Relative path → folder id (paths as normalized by the server). */
  folders: Record<string, number>
  created: Array<{ path: string; id: number }>
  /** Folders that already existed (same name) and were reused instead of creating twins. */
  merged: Array<{ path: string; id: number; name: string }>
}
/** Drag & drop / paste of local folders: makes sure the folder tree exists under parentId. */
export async function ensureFolderTree(parentId: number | null, paths: string[], source: 'drop' | 'paste' = 'drop'): Promise<FolderTreeResult> {
  return (await axios.post('/api/storage/folders/tree', { parentId, paths, source })).data
}

/** R2 objects of a deletion: removed now / queued for cleanup (failed). */
export interface R2DeleteResult { objects: number; deleted: number; failed: number }

/** Deletes the folder, every sub-folder and all files (also from R2). */
/** A protected delete by a non-Super Admin returns 202 { pending: true, request } instead. */
export interface PendingDelete { pending: true; created: boolean; request: DeleteRequest }

export async function deleteFolder(id: number): Promise<{ folders: number; files: number; r2: R2DeleteResult; pending?: false } | PendingDelete> {
  return (await axios.delete(`/api/storage/folders/${id}`)).data
}

// -- Delete approval ("Notify on delete") ------------------------------------------------

export type DeleteRequestStatus = 'pending' | 'approved' | 'rejected'
export interface DeleteRequest {
  id: number
  status: DeleteRequestStatus
  target_type: 'folder' | 'file'
  target_id: number
  target_name: string
  target_path: string | null
  folder_count: number
  file_count: number
  total_bytes: number
  requested_by: number | null
  requested_by_name: string | null
  requested_at: string
  decided_by: number | null
  decided_by_name: string | null
  decided_at: string | null
  decision_note: string | null
  result: { already_deleted?: boolean; folders?: number; files?: number; r2?: R2DeleteResult } | null
}
export interface DeleteRequestList {
  requests: DeleteRequest[]
  counts: Record<DeleteRequestStatus, number>
  canDecide: boolean
}
export async function listDeleteRequests(status: DeleteRequestStatus | 'all' = 'pending'): Promise<DeleteRequestList> {
  return (await axios.get('/api/storage/delete-requests', { params: { status } })).data
}
export async function approveDeleteRequest(id: number): Promise<{ request: DeleteRequest; result: NonNullable<DeleteRequest['result']> }> {
  return (await axios.post(`/api/storage/delete-requests/${id}/approve`)).data
}
export async function rejectDeleteRequest(id: number, note: string): Promise<{ request: DeleteRequest }> {
  return (await axios.post(`/api/storage/delete-requests/${id}/reject`, { note })).data
}
/** Super Admin: true (required), false (not required), null (inherit from the parent folder). */
export async function setDeleteApproval(kind: 'folder' | 'file', id: number, value: boolean | null): Promise<{ delete_approval: number | null; delete_approval_effective: boolean }> {
  return (await axios.put(`/api/storage/${kind}s/${id}/delete-approval`, { value })).data
}
export interface StorageNotification {
  id: number
  type: 'delete_requested' | 'delete_approved' | 'delete_rejected'
  request_id: number | null
  payload: { name?: string; path?: string; kind?: string; actor?: string; note?: string | null } | null
  read_at: string | null
  created_at: string
  /** Seconds since created (DB clock). */
  age_seconds: number
}
export async function listNotifications(): Promise<{ unread: number; notifications: StorageNotification[] }> {
  return (await axios.get('/api/storage/notifications')).data
}
export async function markNotificationsRead(ids?: number[]): Promise<void> {
  await axios.post('/api/storage/notifications/read', ids ? { ids } : {})
}

export interface BulkDeleteResult {
  deleted: { items: number; folders: number; files: number }
  r2: R2DeleteResult
  skipped: Array<{ kind: 'folder' | 'file'; id: number; reason: 'forbidden' | 'not_found' }>
  /** Protected items sent to the approval queue instead of being deleted. */
  pending: Array<{ kind: 'folder' | 'file'; id: number; name: string; requestId: number }>
}
/** Multi-selection delete: folders with everything inside + files, one R2 purge. */
export async function bulkDelete(folderIds: number[], fileIds: number[]): Promise<BulkDeleteResult> {
  return (await axios.post('/api/storage/bulk-delete', { folderIds, fileIds })).data
}

export async function listFiles(params: {
  folderId?: number | 'root'
  search?: string
  page?: number
  pageSize?: number
  sort?: string
  order?: 'asc' | 'desc'
}): Promise<FilesResponse> {
  const resp = await axios.get('/api/storage/files', { params })
  return resp.data
}

export async function getFileDetail(
  id: number
): Promise<{ file: StorageFile; versions: FileVersion[]; capabilities: FolderPermissions }> {
  const resp = await axios.get(`/api/storage/files/${id}`)
  return resp.data
}

export async function requestUploadUrl(payload: {
  folderId: number
  fileName: string
  fileSize: number
  mimeType: string
  /** Folder drop in reference number mode: the server stores "<no_referensi>_<file name>_REVISI.<ext>". */
  noReferensi?: string
}): Promise<{ uploadUrl: string; objectKey: string; uploadToken: string; expiresIn: number; largeFile?: boolean; warnMb?: number }> {
  const resp = await axios.post('/api/storage/files/upload-url', payload)
  return resp.data
}

/** Direct PUT to R2 with progress reporting via XHR (axios has no upload progress in browsers). */
export function putFileToR2(
  uploadUrl: string,
  file: File,
  onProgress: (pct: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', uploadUrl)
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * 100))
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else reject(new Error(`Storage rejected the upload (HTTP ${xhr.status}).`))
    }
    xhr.onerror = () =>
      reject(
        new Error(
          'Network error during upload. Check R2 CORS rules for your origin (PUT allowed).'
        )
      )
    xhr.send(file)
  })
}

/** Reference number mode for dropped folders (server/dropReferensi.js). */
export interface DropReferensiStatus {
  /** Switched on by a Super Admin. */
  enabled: boolean
  /** The user's role may use it. */
  allowed: boolean
  /** enabled and allowed: a folder drop asks for a reference number. */
  active: boolean
  /** Super Admin only: roles with the permission. */
  roles?: Array<{ id: number; name: string }>
}

export async function getDropReferensi(): Promise<DropReferensiStatus> {
  return (await axios.get('/api/storage/settings')).data.dropReferensi
}

export async function setDropReferensiEnabled(enabled: boolean): Promise<DropReferensiStatus> {
  return (await axios.put('/api/storage/settings', { dropReferensiEnabled: enabled })).data.dropReferensi
}

/** Where an upload came from (audit trail): the Upload button, drag & drop or paste. */
export type UploadSource = 'picker' | 'drop' | 'paste'

export async function completeUpload(uploadToken: string, source: UploadSource = 'picker'): Promise<StorageFile> {
  const resp = await axios.post('/api/storage/files/complete-upload', { uploadToken, source })
  return resp.data.file
}

export async function getDownloadUrl(id: number): Promise<string> {
  const resp = await axios.get(`/api/storage/files/${id}/download-url`)
  return resp.data.url
}

export async function getPreviewUrl(id: number): Promise<string> {
  const resp = await axios.get(`/api/storage/files/${id}/preview-url`)
  return resp.data.url
}

export async function updateFile(
  id: number,
  payload: { name?: string; folderId?: number }
): Promise<StorageFile> {
  const resp = await axios.put(`/api/storage/files/${id}`, payload)
  return resp.data.file
}

export async function deleteFile(id: number): Promise<{ ok: true; pending?: false } | PendingDelete> {
  return (await axios.delete(`/api/storage/files/${id}`)).data
}

export async function getFolderPermissions(
  id: number
): Promise<{ permissions: PermissionRow[]; roles: RoleRow[] }> {
  const resp = await axios.get(`/api/storage/folders/${id}/permissions`)
  return resp.data
}

export async function putFolderPermissions(
  id: number,
  permissions: Array<Partial<PermissionRow> & { role_id: number }>
): Promise<void> {
  await axios.put(`/api/storage/folders/${id}/permissions`, { permissions })
}

export async function listAuditLogs(params: {
  page?: number
  pageSize?: number
  search?: string
  action?: string
}): Promise<{ logs: AuditLog[]; total: number; page: number; pageSize: number }> {
  const resp = await axios.get('/api/storage/audit-logs', { params })
  return resp.data
}

export function errorMessage(err: unknown, fallback = 'Request failed.'): string {
  const e = err as { response?: { data?: { message?: string } }; message?: string }
  return e.response?.data?.message || e.message || fallback
}

// ---------------------------------------------------------------------------
// Shared display helpers
// ---------------------------------------------------------------------------

/** Locale-aware size ("1.5 MB" / "1,5 MB"). */
export function formatBytes(bytes: number): string {
  return formatBytesLocalized(bytes)
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(String(iso).replace(' ', 'T') + (String(iso).includes('Z') ? '' : 'Z'))
  if (Number.isNaN(d.getTime())) return String(iso)
  return formatDateTime(d) // locale-aware; parsing above is unchanged
}

// --- Folder actions: download all (zip) + bulk create from Excel --------------------------

export interface DownloadAllSummary {
  folder: string
  files: number
  bytes: number
  folders: number
  skippedFolders: number
  /** Folders without any file (sub-folders included): empty folders in the zip. */
  emptyFolders: number
  tooLarge: boolean
  filename: string
}
/** What "Download all" would put in the zip (permission-filtered, incl. sub-folders). */
export async function getDownloadAllSummary(folderId: number): Promise<DownloadAllSummary> {
  return (await axios.get(`/api/storage/folders/${folderId}/download-all/summary`)).data
}
/** Same-origin GET (session cookie): the browser streams the zip to disk. */
export function downloadAllUrl(folderId: number): string {
  return `/api/storage/folders/${folderId}/download-all`
}

export type BulkSkipReason = 'duplicate_in_file' | 'exists' | 'invalid'
export interface BulkFolderResult {
  sheet: string
  total: number
  created: Array<{ id: number; row: number; name: string }>
  skipped: Array<{ row: number; name: string; reason: BulkSkipReason; firstRow?: number }>
}
/** Creates one folder per Excel row in `parentId` (null = root); duplicates are skipped. */
export async function bulkCreateFolders(parentId: number | null, file: { name: string; data: string } | { name: string; source: 'data_warrior'; fileId: number }): Promise<BulkFolderResult> {
  return (await axios.post('/api/storage/folders/bulk', { parentId, file })).data
}

// --- Multi-selection download (folders + files of one view) -------------------------------

export interface SelectionDownloadSummary { files: number; bytes: number; skippedFolders: number; emptyFolders: number; tooLarge: boolean; filename: string }
function selectionQuery(folderIds: number[], fileIds: number[], name: string): string {
  const q = new URLSearchParams()
  if (folderIds.length) q.set('folders', folderIds.join(','))
  if (fileIds.length) q.set('files', fileIds.join(','))
  if (name) q.set('name', name)
  return q.toString()
}
export async function getSelectionDownloadSummary(folderIds: number[], fileIds: number[], name: string): Promise<SelectionDownloadSummary> {
  return (await axios.get(`/api/storage/download-selection/summary?${selectionQuery(folderIds, fileIds, name)}`)).data
}
/** Same-origin GET (session cookie): the browser streams the zip to disk. */
export function selectionDownloadUrl(folderIds: number[], fileIds: number[], name: string): string {
  return `/api/storage/download-selection?${selectionQuery(folderIds, fileIds, name)}`
}
