import axios from 'axios'

/** Asset Management (Mobil & Gudang) + lease reminders — API client. */

export type AssetType = 'mobil' | 'gudang'
export type Ownership = 'sewa' | 'milik'
export type DueStatus = 'owned' | 'no_date' | 'expired' | 'critical' | 'reminder' | 'active'
export type DueFilter = 'reminder' | 'critical' | 'expired' | 'active' | 'no_date'
export type RecipientMode = 'default' | 'custom'
export type ReminderSlot = 'login' | '10:00' | '12:00' | '15:00'

export interface RecipientRole { id: number; name: string; description?: string | null }
export interface RecipientUser { id: number; username: string; full_name: string | null; roles?: string[] }
export interface Recipients { roles: RecipientRole[]; users: RecipientUser[] }

export interface Asset {
  id: number
  vendor_name: string
  asset_type: AssetType
  plate_no: string | null
  location: string
  ownership: Ownership
  start_date: string | null
  end_date: string | null
  recipient_mode: RecipientMode
  notes: string | null
  label: string
  days_left: number | null
  due_status: DueStatus
  updated_at: string | null
  updated_by: string | null
  recipients?: Recipients
}

export interface AssetInput {
  vendor_name: string
  asset_type: AssetType
  plate_no: string
  location: string
  ownership: Ownership
  start_date: string
  end_date: string
  notes: string
  recipient_mode: RecipientMode
  recipients: { roles: string[]; users: number[] }
}

export interface AssetListQuery {
  type?: AssetType | ''
  ownership?: Ownership | ''
  due?: DueFilter | ''
  search?: string
  page?: number
  pageSize?: number
}

export interface AssetList {
  rows: Asset[]
  total: number
  page: number
  pages: number
  pageSize: number
  counts: Record<DueFilter | 'all', number>
  today: string
}

export interface AssetMeta {
  canManage: boolean
  options: { roles: RecipientRole[]; users: RecipientUser[] }
  defaultRecipients: Recipients
  window: { from: number; to: number }
  slots: string[]
}

/** One active lease reminder (sent by "System"). */
export interface LeaseReminder {
  id: number
  asset_id: number
  vendor_name: string
  asset_type: AssetType
  plate_no: string | null
  location: string
  end_date: string
  days_left: number
  slot: ReminderSlot
  unread: boolean
  created_at: string
  age_seconds: number
  source: 'system'
}

export async function assetMeta(): Promise<AssetMeta> {
  return (await axios.get('/api/assets/meta')).data
}
export async function listAssets(q: AssetListQuery): Promise<AssetList> {
  const params: Record<string, string | number> = {}
  for (const [k, v] of Object.entries(q)) if (v !== '' && v !== undefined && v !== null) params[k] = v as string | number
  return (await axios.get('/api/assets', { params })).data
}
export async function getAsset(id: number): Promise<Asset> {
  return (await axios.get(`/api/assets/${id}`)).data.asset
}
export async function createAsset(input: AssetInput): Promise<Asset> {
  return (await axios.post('/api/assets', input)).data.asset
}
export async function updateAsset(id: number, input: AssetInput): Promise<Asset> {
  return (await axios.put(`/api/assets/${id}`, input)).data.asset
}
export async function deleteAsset(id: number): Promise<void> {
  await axios.delete(`/api/assets/${id}`)
}
export async function saveDefaultRecipients(input: { roles: string[]; users: number[] }): Promise<Recipients> {
  return (await axios.put('/api/assets/recipients/default', input)).data.recipients
}

export async function listLeaseReminders(): Promise<LeaseReminder[]> {
  return (await axios.get('/api/lease-reminders')).data.reminders || []
}
export async function markLeaseRemindersRead(ids: number[]): Promise<void> {
  await axios.post('/api/lease-reminders/read', { ids })
}
export async function dismissLeaseReminder(id: number): Promise<void> {
  await axios.post(`/api/lease-reminders/${id}/dismiss`)
}
