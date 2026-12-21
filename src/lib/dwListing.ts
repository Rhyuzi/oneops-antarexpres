/**
 * Data Warrior listing rules on the page (pure; unit/component-tested in
 * tests/test-dw-list-scope.js). The server applies the same scope to the
 * files (server/storageListScope.js):
 *
 *   All folders, no search   top folders only — no files (they live in folders)
 *   a folder, no search      its sub-folders + its own files
 *   search                   matching folders AND files of the whole context:
 *                            every folder (All folders) or the folder's sub-tree,
 *                            each file showing the folder it is in
 */
import type { FileCapabilities, StorageFile, StorageFolder } from './storageApi'

type FolderLike = Pick<StorageFolder, 'id' | 'parent_id' | 'name'>
type Current = number | 'root'

const term = (search: string | null | undefined): string => String(search ?? '').trim().toLowerCase()

/** Folders below `rootId` (all depths), in the store's order. */
export function descendantsOf<T extends FolderLike>(folders: readonly T[], rootId: number): T[] {
  const below = new Set<number>([rootId])
  let grew = true
  while (grew) {
    grew = false
    for (const f of folders) {
      if (f.parent_id !== null && below.has(f.parent_id) && !below.has(f.id)) {
        below.add(f.id)
        grew = true
      }
    }
  }
  return folders.filter((f) => f.id !== rootId && below.has(f.id))
}

/** Folder cards of the view: children of the current place, or the matching folders of its context while searching. */
export function foldersInView<T extends FolderLike>(folders: readonly T[], current: Current, search?: string | null): T[] {
  const q = term(search)
  if (!q) return folders.filter((f) => f.parent_id === (current === 'root' ? null : current))
  const context = current === 'root' ? [...folders] : descendantsOf(folders, current)
  return context.filter((f) => f.name.toLowerCase().includes(q))
}

/** Rights for a file: its own folder's (search results span folders), else the listing's. */
export function fileCapsOf(file: Pick<StorageFile, 'capabilities'>, listing: FileCapabilities | null | undefined): FileCapabilities | null {
  return file.capabilities ?? listing ?? null
}

/**
 * What the page says when something is missing:
 *   noSearchResults   searching, nothing matches
 *   emptyRoot         All folders without any folder you may see
 *   emptyFolder       a folder without sub-folders or files
 * and, with folders but no files to show (no search): a hint line —
 *   pickFolder        on All folders (files are inside the folders)
 *   noFilesHere       in a folder (only its sub-folders hold files)
 */
export function listingState(p: { current: Current; search?: string | null; folders: number; files: number }): {
  empty: 'noSearchResults' | 'emptyRoot' | 'emptyFolder' | null
  filesHint: 'pickFolder' | 'noFilesHere' | null
} {
  const searching = term(p.search) !== ''
  if (!p.folders && !p.files) {
    return { empty: searching ? 'noSearchResults' : p.current === 'root' ? 'emptyRoot' : 'emptyFolder', filesHint: null }
  }
  if (searching || p.files) return { empty: null, filesHint: null }
  return { empty: null, filesHint: p.current === 'root' ? 'pickFolder' : 'noFilesHere' }
}
