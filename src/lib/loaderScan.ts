/**
 * 3PL Loader → Scan resi: selection rules (pure, unit-tested in
 * tests/test-loader-scan.js). The server enforces the same rules
 * (server/loader/scan.js resolveContext): no scan without wilayah + cabang.
 *
 *   wilayah → cabang   cabang options come from the chosen wilayah only;
 *                      changing the wilayah clears a cabang of another wilayah
 *                      and picks the only cabang automatically.
 *   scope              a leader hub's wilayah is fixed by the account
 *                      (server/loader/scanScope.js); they only pick the cabang.
 *   scan card          shown only once wilayah AND cabang are chosen.
 */

export interface CabangOption { id: number; name: string }
export interface WilayahScanOption { id: number; name: string; cabang: CabangOption[] }
export interface ScanSelection { wilayahId: number | null; kotaId: number | null }
export type ScanBlock = 'wilayah' | 'cabang' | 'closed' | 'permission' | null
/** all = free choice; scoped = wilayah fixed by the account (leader hub); missing = leader hub without a wilayah. */
export type ScanScope =
  | { mode: 'all' }
  | { mode: 'missing' }
  | { mode: 'scoped'; wilayahId: number; wilayahName: string | null; kotaIds: number[] | null }

/** Cabang of a wilayah ([] when none chosen). */
export function cabangOptions(options: readonly WilayahScanOption[], wilayahId: number | null): CabangOption[] {
  return options.find((w) => w.id === wilayahId)?.cabang ?? []
}

/** New wilayah: keep the cabang only when it belongs to it; a single cabang is picked for you. */
export function selectWilayah(options: readonly WilayahScanOption[], sel: ScanSelection, wilayahId: number | null): ScanSelection {
  const cabang = cabangOptions(options, wilayahId)
  if (sel.kotaId !== null && cabang.some((c) => c.id === sel.kotaId)) return { wilayahId, kotaId: sel.kotaId }
  return { wilayahId, kotaId: cabang.length === 1 ? cabang[0].id : null }
}

/** New cabang: ignored unless it belongs to the chosen wilayah. */
export function selectCabang(options: readonly WilayahScanOption[], sel: ScanSelection, kotaId: number | null): ScanSelection {
  if (kotaId === null) return { ...sel, kotaId: null }
  return cabangOptions(options, sel.wilayahId).some((c) => c.id === kotaId) ? { ...sel, kotaId } : sel
}

/** Why scanning is blocked right now (null = ready). */
export function scanBlock(sel: ScanSelection, opts: { closed?: boolean; canScan?: boolean } = {}): ScanBlock {
  if (opts.canScan === false) return 'permission'
  if (sel.wilayahId === null) return 'wilayah'
  if (sel.kotaId === null) return 'cabang'
  if (opts.closed) return 'closed'
  return null
}

/** Wilayah picker locked by the account (leader hub)? */
export function wilayahLocked(scope: ScanScope | null | undefined): boolean {
  return Boolean(scope && scope.mode === 'scoped')
}

/**
 * Selection when the page opens: a leader hub gets the wilayah of the
 * account (only the cabang comes from the saved choice); others get the saved
 * choice when it still exists.
 */
export function initialSelection(options: readonly WilayahScanOption[], scope: ScanScope | null | undefined, saved: Partial<ScanSelection> | null | undefined): ScanSelection {
  const empty: ScanSelection = { wilayahId: null, kotaId: null }
  if (scope && scope.mode === 'missing') return empty
  const kotaId = saved && typeof saved.kotaId === 'number' ? saved.kotaId : null
  const wilayahId = scope && scope.mode === 'scoped' ? scope.wilayahId : saved && typeof saved.wilayahId === 'number' ? saved.wilayahId : null
  if (wilayahId === null || !options.some((o) => o.id === wilayahId)) return empty
  return selectWilayah(options, { wilayahId: null, kotaId }, wilayahId)
}

/** The scan card only appears once wilayah AND cabang are chosen (and the account may scan somewhere). */
export function scanCardVisible(sel: ScanSelection, scope?: ScanScope | null): boolean {
  if (scope && scope.mode === 'missing') return false
  return sel.wilayahId !== null && sel.kotaId !== null
}

/** Scanner / paste text → resi (trimmed, upper case, no spaces), like the server. */
export function splitResi(text: string): string[] {
  return String(text || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
}

/** A scanned resi is exactly 12 digits (0-9) — same rule as server/loader/scan.js isValidResi. */
const RESI_LENGTH = 12

/** Why a resi is rejected (null = valid): empty, letters / symbols, or not 12 digits. */
export type ResiProblem = 'empty' | 'not_number' | 'length'
export function resiProblem(resi: unknown): ResiProblem | null {
  const v = typeof resi === 'number' ? String(resi) : typeof resi === 'string' ? resi.trim() : ''
  if (!v) return 'empty'
  if (!/^\d+$/.test(v)) return 'not_number'
  if (v.length !== RESI_LENGTH) return 'length'
  return null
}


/** YYYY-MM-DD in Asia/Jakarta (UTC+7), the default operational date. */
export function jakartaToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10)
}

// -- scan history (scan_resi.history) ------------------------------------------------------

/** YYYY-MM-DD plus n days (negative = back). */
export function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export type HistoryPreset = 'today' | 'yesterday' | 'last7' | 'last30'
/** Quick date ranges of the history page (relative to today, Asia/Jakarta). */
export function historyPresetRange(preset: HistoryPreset, today: string): { dateFrom: string; dateTo: string } {
  if (preset === 'yesterday') {
    const y = shiftDate(today, -1)
    return { dateFrom: y, dateTo: y }
  }
  if (preset === 'last7') return { dateFrom: shiftDate(today, -6), dateTo: today }
  if (preset === 'last30') return { dateFrom: shiftDate(today, -29), dateTo: today }
  return { dateFrom: today, dateTo: today }
}

/** Which quick range matches the chosen dates (null = custom). */
export function activePreset(dateFrom: string, dateTo: string, today: string): HistoryPreset | null {
  for (const p of ['today', 'yesterday', 'last7', 'last30'] as const) {
    const r = historyPresetRange(p, today)
    if (r.dateFrom === dateFrom && r.dateTo === dateTo) return p
  }
  return null
}

/** Same limit as the server (scan.js HISTORY_MAX_DAYS). */
export const HISTORY_MAX_DAYS = 92
/** Why a date range cannot be searched (null = fine). */
export function historyRangeProblem(dateFrom: string, dateTo: string): 'invalid' | 'order' | 'too_long' | null {
  const ok = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
  if (!ok(dateFrom) || !ok(dateTo)) return 'invalid'
  if (dateFrom > dateTo) return 'order'
  const days = Math.round((Date.parse(`${dateTo}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / 86400000) + 1
  return days > HISTORY_MAX_DAYS ? 'too_long' : null
}

/**
 * History delete plan (pure): chosen rows → one request per batch + kind,
 * because the server deletes per batch (delete-processed needs
 * scan_resi.delete, delete-unprocessed scan_resi.delete_unprocessed, and it
 * re-checks the state). Rows the user may not delete are left out (skipped).
 */
export interface HistoryDeleteRow { id: number; batchId: number; state: 'processed' | 'unprocessed' }
export interface HistoryDeleteCall { batchId: number; kind: 'processed' | 'unprocessed'; itemIds: number[] }
export function planHistoryDelete(
  rows: readonly HistoryDeleteRow[],
  can: { processed: boolean; unprocessed: boolean }
): { calls: HistoryDeleteCall[]; skipped: number } {
  const calls = new Map<string, HistoryDeleteCall>()
  let skipped = 0
  for (const r of rows) {
    if (!can[r.state]) {
      skipped++
      continue
    }
    const key = `${r.batchId}:${r.state}`
    const call = calls.get(key) ?? { batchId: r.batchId, kind: r.state, itemIds: [] }
    if (!call.itemIds.includes(r.id)) call.itemIds.push(r.id)
    calls.set(key, call)
  }
  return { calls: [...calls.values()], skipped }
}
