/**
 * Lease reminders + asset display helpers (pure, unit-tested in
 * tests/test-lease-reminder-ui.js).
 *   templateParts — "{system}: … {asset} … {date}" → plain / highlighted parts
 *                   (every placeholder is rendered bold; no HTML in dictionaries)
 *   reminderParts — translated parts of one reminder ("System" is the sender)
 *   assetLabel    — "Vendor - Mobil" / "Vendor - Gudang" (localized type)
 *   dueLabel      — "H-7" / "Due today" / "3 days overdue"
 */
import { formatDate, t, type MessageKey } from '../i18n'
import type { AssetType, DueStatus, LeaseReminder, Ownership, ReminderSlot } from './assetsApi'

export interface TemplatePart {
  text: string
  /** Placeholder name for highlighted parts; null = plain text. */
  role: string | null
}

/** Template + values → parts. Unknown placeholders stay as plain text. */
export function templateParts(template: string, values: Record<string, string>): TemplatePart[] {
  const out: TemplatePart[] = []
  const re = /\{(\w+)\}/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(template))) {
    if (!(m[1] in values)) continue
    if (m.index > last) out.push({ text: template.slice(last, m.index), role: null })
    out.push({ text: values[m[1]], role: m[1] })
    last = m.index + m[0].length
  }
  if (last < template.length) out.push({ text: template.slice(last), role: null })
  return out
}

const TYPE_KEY: Record<AssetType, MessageKey> = { mobil: 'assets.typeMobil', gudang: 'assets.typeGudang' }
const OWN_KEY: Record<Ownership, MessageKey> = { sewa: 'assets.ownSewa', milik: 'assets.ownMilik' }

export function typeLabel(type: AssetType): string {
  return TYPE_KEY[type] ? t(TYPE_KEY[type]) : type
}
export function ownershipLabel(o: Ownership): string {
  return OWN_KEY[o] ? t(OWN_KEY[o]) : o
}

/** "Vendor - Mobil" / "Vendor - Gudang" (type follows the language). */
export function assetLabel(vendor: string, type: AssetType): string {
  return t('assets.labelFormat', { vendor, type: typeLabel(type) })
}

/** Days left → "H-7" (≥1), "Due today" (0), "3 days overdue" (<0). */
export function dueLabel(days: number | null | undefined): string {
  if (days === null || days === undefined || !Number.isFinite(days)) return t('common.dash')
  if (days > 0) return t('assets.hDays', { days: String(days) })
  if (days === 0) return t('assets.dueToday')
  return t('assets.overdue', { days: String(-days) })
}

/** Badge classes per due status. */
export const DUE_BADGE: Record<DueStatus, string> = {
  reminder: 'bg-amber-50 text-amber-800 ring-amber-200',
  critical: 'bg-orange-50 text-orange-800 ring-orange-200',
  expired: 'bg-rose-50 text-rose-700 ring-rose-200',
  active: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  no_date: 'bg-slate-50 text-slate-500 ring-slate-200',
  owned: 'bg-sky-50 text-sky-700 ring-sky-200',
}

const DUE_KEY: Record<DueStatus, MessageKey> = {
  reminder: 'assets.due.reminder',
  critical: 'assets.due.critical',
  expired: 'assets.due.expired',
  active: 'assets.due.active',
  no_date: 'assets.due.no_date',
  owned: 'assets.due.owned',
}
export function dueStatusLabel(s: DueStatus): string {
  return DUE_KEY[s] ? t(DUE_KEY[s]) : s
}

export function slotLabel(slot: ReminderSlot): string {
  return slot === 'login' ? t('assets.reminder.slotLogin') : t('assets.reminder.slot', { time: slot })
}

/** Translated parts of one reminder, sent by "System". Gudang has no No Pol. */
export function reminderParts(r: Pick<LeaseReminder, 'vendor_name' | 'asset_type' | 'plate_no' | 'location' | 'end_date' | 'days_left'>): TemplatePart[] {
  const withPlate = r.asset_type === 'mobil' && Boolean(r.plate_no)
  return templateParts(t(withPlate ? 'assets.reminder.textMobil' : 'assets.reminder.textGudang'), {
    system: t('assets.reminder.system'),
    asset: assetLabel(r.vendor_name, r.asset_type),
    plate: r.plate_no || '',
    location: r.location,
    date: formatDate(`${r.end_date}T00:00:00`),
    days: dueLabel(r.days_left),
  })
}
