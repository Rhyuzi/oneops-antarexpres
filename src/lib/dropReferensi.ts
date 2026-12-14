/**
 * Data Warrior — reference number mode for dropped folders (pure rules).
 *
 * Every file inside a dropped folder is stored as "<no_referensi>_<file name>_REVISI.<ext>".
 * The referensi belongs to the TOP folder of the drop, so its sub-folders share
 * it. The server applies the name (server/dropReferensi.js); this copy drives the
 * input check and the preview — tests/test-drop-referensi.js compares the two.
 */
import { dirKey, normalizeDir, type LocalEntry } from './localDrop'

export const MAX_REFERENSI = 60
const MAX_FILE_NAME = 120

export type ReferensiError = 'required' | 'tooLong' | 'noAlnum'

export function cleanReferensi(raw: string): string {
  return String(raw ?? '')
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, '')
    .replace(/[\s\u0000-\u001F\u007F]+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
}

/** Null = usable. */
export function referensiError(raw: string): ReferensiError | null {
  const s = cleanReferensi(raw)
  if (!s) return 'required'
  if (s.length > MAX_REFERENSI) return 'tooLong'
  if (!/[\p{L}\p{N}]/u.test(s)) return 'noAlnum'
  return null
}

/** The reference as part of a file name: spaces and unsafe characters become one underscore. */
function safePart(raw: string): string {
  return String(raw)
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, '')
    .replace(/[\s\\/:*?"<>|\u0000-\u001F\u007F]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
}

/**
 * "REF1" + "surat jalan.pdf" → "REF1_surat jalan_REVISI.pdf": the real file name
 * stays as it is (only the reference is made safe). The reference and _REVISI are
 * never doubled; a long name is shortened, never its ending.
 * `copy` (> 0) tells same-named files apart: "REF1_surat jalan_(1)_REVISI.pdf".
 */
export function withReferensi(referensi: string, fileName: string, copy = 0): string {
  const name = String(fileName).trim()
  const ext = (/\.[a-z0-9]{1,20}$/i.exec(name) || [''])[0]
  const ref = safePart(referensi)
  let stem = name.slice(0, name.length - ext.length).replace(/(?:(?:^|[_ ])REVISI)+$/i, '')
  if (stem.toLowerCase().startsWith(`${ref.toLowerCase()}_`)) stem = stem.slice(ref.length + 1)
  else if (stem.toLowerCase() === ref.toLowerCase()) stem = ''
  const end = `${copy ? `_(${copy})` : ''}_REVISI${ext}`
  stem = stem
    .slice(0, MAX_FILE_NAME - ref.length - 1 - end.length)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trim()
  return `${ref}${stem ? `_${stem}` : ''}${end}`
}

/** Key of the top folder of a path ("Box A/2026" → "box a"). */
export const topKey = (dir: string) => dirKey(dir).split('/')[0]

export interface DropFolder {
  key: string
  name: string
  fileCount: number
  /** First file, for the name preview. */
  sample: string
}

/** Top folders of a drop that contain files (empty folders need no referensi) + files outside any folder. */
export function foldersNeedingReferensi(entries: readonly LocalEntry[]): { folders: DropFolder[]; looseFiles: number } {
  const map = new Map<string, DropFolder>()
  let looseFiles = 0
  for (const e of entries) {
    if (!e.file) continue
    const dir = normalizeDir(e.dir)
    if (!dir) {
      looseFiles += 1
      continue
    }
    const key = topKey(dir)
    const hit = map.get(key)
    if (hit) hit.fileCount += 1
    else map.set(key, { key, name: dir.split('/')[0], fileCount: 1, sample: e.file.name })
  }
  return { folders: [...map.values()], looseFiles }
}
