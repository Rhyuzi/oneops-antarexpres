/**
 * Social-feed style notifications (Data Warrior → Delete requests).
 * Pure helpers, unit-tested in tests/test-notification-feed.js:
 *   feedParts  — splits a translated template ("{actor} asked to delete
 *                "{name}".") into plain / highlighted parts, so the actor and
 *                the target render bold without HTML in the dictionaries
 *   initials   — avatar letters ("Budi Santoso" → "BS")
 *   avatarTone — stable avatar colour per name
 *   relativeAge — "just now" / "5 min ago" / "3 days ago" from an age in
 *                seconds (computed by the DB, so no time-zone guessing)
 */
import { intlLocale, t, type MessageKey } from '../i18n'

export type NotificationType = 'delete_requested' | 'delete_approved' | 'delete_rejected'

export interface FeedPart {
  text: string
  /** 'actor' | 'target' are highlighted; null = plain text. */
  role: 'actor' | 'target' | null
}

/** Per type: message key, action icon and its colours. */
export const NOTIFICATION_META: Record<NotificationType, { key: MessageKey; icon: 'request' | 'approved' | 'rejected'; badge: string }> = {
  delete_requested: { key: 'storage.notifRequested', icon: 'request', badge: 'bg-amber-500 text-white' },
  delete_approved: { key: 'storage.notifApproved', icon: 'approved', badge: 'bg-emerald-500 text-white' },
  delete_rejected: { key: 'storage.notifRejected', icon: 'rejected', badge: 'bg-rose-500 text-white' },
}

/** Template "{actor} … {name} …" + values → parts (unknown placeholders stay as text). */
export function feedParts(template: string, values: { actor: string; name: string }): FeedPart[] {
  const out: FeedPart[] = []
  const re = /\{(actor|name)\}/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(template))) {
    if (m.index > last) out.push({ text: template.slice(last, m.index), role: null })
    out.push(m[1] === 'actor' ? { text: values.actor, role: 'actor' } : { text: values.name, role: 'target' })
    last = m.index + m[0].length
  }
  if (last < template.length) out.push({ text: template.slice(last), role: null })
  return out
}

/** Translated parts of one notification (current locale). */
export function notificationParts(type: NotificationType, payload: { actor?: string; name?: string } | null): FeedPart[] {
  const meta = NOTIFICATION_META[type] || NOTIFICATION_META.delete_requested
  return feedParts(t(meta.key), { actor: payload?.actor || '?', name: payload?.name || '?' })
}

export function initials(name: string | null | undefined): string {
  // Letters / digits only: "Finance (Test)" → "FT", not "F(".
  const words = String(name || '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (!words.length) return '?'
  const letters = words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[words.length - 1][0]
  return letters.toUpperCase()
}

const TONES = ['bg-indigo-500', 'bg-sky-500', 'bg-violet-500', 'bg-teal-500', 'bg-fuchsia-500', 'bg-orange-500', 'bg-cyan-600', 'bg-pink-500']
/** Same name → same avatar colour. */
export function avatarTone(name: string | null | undefined): string {
  let h = 0
  for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return TONES[h % TONES.length]
}

/** Age in seconds → short relative text in the current locale. */
export function relativeAge(ageSeconds: number | null | undefined): string {
  const s = Math.max(0, Math.round(Number(ageSeconds) || 0))
  if (s < 45) return t('storage.feedJustNow')
  const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto', style: 'short' })
  if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute')
  if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour')
  if (s < 7 * 86400) return rtf.format(-Math.round(s / 86400), 'day')
  if (s < 30 * 86400) return rtf.format(-Math.round(s / (7 * 86400)), 'week')
  return rtf.format(-Math.round(s / (30 * 86400)), 'month')
}
