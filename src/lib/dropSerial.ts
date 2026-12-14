/**
 * Data Warrior — serial number mode for dropped folders (pure rules).
 *
 * Every file inside a dropped folder is stored as "<serial> - <file name>".
 * The serial belongs to the TOP folder of the drop, so its sub-folders share
 * it. The server applies the name (server/dropSerial.js); this copy drives the
 * input check and the preview — tests/test-drop-serial.js compares the two.
 */
import { dirKey, normalizeDir, type LocalEntry } from './localDrop'

export const MAX_SERIAL = 60

export type SerialError = 'required' | 'tooLong' | 'invalidChars' | 'noAlnum'

export function cleanSerial(raw: string): string {
  return String(raw ?? '')
    .replace(/[​-‏⁠﻿]/g, '')
    .replace(/[\s\u0000-\u001F\u007F]+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
}

/** Null = usable. */
export function serialError(raw: string): SerialError | null {
  const s = cleanSerial(raw)
  if (!s) return 'required'
  if (s.length > MAX_SERIAL) return 'tooLong'
  if (/[\\/:*?"<>|]/.test(s)) return 'invalidChars'
  if (!/[\p{L}\p{N}]/u.test(s)) return 'noAlnum'
  return null
}

export function withSerial(serial: string, fileName: string): string {
  const prefix = `${serial} - `
  const name = fileName.trim()
  return name.toLowerCase().startsWith(prefix.toLowerCase()) ? name : prefix + name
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

/** Top folders of a drop that contain files (empty folders need no serial) + files outside any folder. */
export function foldersNeedingSerial(entries: readonly LocalEntry[]): { folders: DropFolder[]; looseFiles: number } {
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
