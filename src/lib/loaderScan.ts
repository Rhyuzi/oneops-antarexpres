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
