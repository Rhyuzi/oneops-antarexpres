/**
 * Data Warrior — rename rules shared by the F2 shortcut, the ⋮ menu and the
 * rename dialog. Pure (tests/test-rename.js); the server checks again.
 */

export const FOLDER_NAME_MAX = 191
export const FILE_NAME_MAX = 120

/** Where a key press belongs to the text being typed, not to the file list. */
const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

export function isTypingTarget(target: unknown): boolean {
  const el = target as { closest?: (s: string) => unknown; isContentEditable?: boolean } | null
  if (!el || typeof el.closest !== 'function') return false
  return Boolean(el.isContentEditable || el.closest(TYPING))
}

export interface KeyLike {
  key: string
  target?: unknown
  shiftKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  metaKey?: boolean
  repeat?: boolean
  defaultPrevented?: boolean
}

/** Plain F2 outside text fields. */
export function isRenameShortcut(e: KeyLike): boolean {
  return (
    e.key === 'F2' &&
    !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey &&
    !e.repeat && !e.defaultPrevented &&
    !isTypingTarget(e.target)
  )
}

/** The item F2 renames: the only selected one, else the focused one. */
export function renameKey(selected: readonly string[], active: string | null): { key: string } | { problem: 'none' | 'many' } {
  if (selected.length > 1) return { problem: 'many' }
  const key = selected[0] ?? active
  return key ? { key } : { problem: 'none' }
}

/** Extension with its dot (".pdf"); all-digit endings ("v1.2") are part of the name. */
export function extensionOf(name: string): string {
  const m = /\.([a-z0-9]{1,20})$/i.exec(name)
  return m && !/^\d+$/.test(m[1]) ? m[0] : ''
}

/** Text selected when the dialog opens: the name without its extension. */
export function stemLength(kind: 'folder' | 'file', name: string): number {
  return kind === 'file' ? name.length - extensionOf(name).length : name.length
}

/** What will be saved: spaces tidied, a removed extension put back. */
export function finalName(kind: 'folder' | 'file', input: string, original: string): string {
  const name = input.replace(/\s+/g, ' ').trim()
  if (kind === 'folder' || !name) return name
  if (extensionOf(name)) return name
  const stem = name.replace(/[. ]+$/, '')
  return stem ? stem + extensionOf(original) : ''
}

export type RenameError = 'empty' | 'invalidChars' | 'tooLong' | 'conflict'

/** Null = may be saved. `siblings`: the other names in the same folder. */
export function renameError(kind: 'folder' | 'file', input: string, original: string, siblings: readonly string[]): RenameError | null {
  const name = finalName(kind, input, original)
  // ".pdf" / "..": nothing left that names the item.
  if (!name || /^\.+$/.test(name) || (kind === 'file' && name === extensionOf(name))) return 'empty'
  // eslint-disable-next-line no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001F]/.test(name)) return 'invalidChars'
  if (name.length > (kind === 'folder' ? FOLDER_NAME_MAX : FILE_NAME_MAX)) return 'tooLong'
  const lower = name.toLowerCase()
  if (siblings.some((s) => s.toLowerCase() === lower)) return 'conflict'
  return null
}
