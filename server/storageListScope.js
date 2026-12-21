"use strict";

/**
 * Data Warrior file list — which files a listing may contain (pure,
 * unit-tested in tests/test-dw-list-scope.js; used by GET /api/storage/files).
 *
 *   All folders (root), no search   → NO files: every file lives in a folder,
 *                                     so the root shows only the top folders
 *                                     (empty state when there are none).
 *   a folder, no search             → the files directly in that folder only
 *                                     (never those of its sub-folders).
 *   search on All folders           → matching files of EVERY folder the user
 *                                     may view.
 *   search in a folder              → matching files of that folder and its
 *                                     sub-folders (the user may view).
 *
 * Folder permissions (can_view per role) are applied on top by the route.
 */

function isRootId(id) {
  return id === null || id === undefined || id === "root" || id === "" || id === 0 || id === "0";
}

/** @returns {"none" | "folder" | "folder_tree" | "all"} */
function listScope(folderId, search) {
  const searching = String(search === undefined || search === null ? "" : search).trim() !== "";
  if (isRootId(folderId)) return searching ? "all" : "none";
  return searching ? "folder_tree" : "folder";
}

/** Ids of every folder below rootId (not rootId itself), from [{ id, parent_id }]. */
function descendantIds(folders, rootId) {
  const children = new Map();
  for (const f of folders) {
    const p = f.parent_id === null || f.parent_id === undefined ? null : Number(f.parent_id);
    if (!children.has(p)) children.set(p, []);
    children.get(p).push(Number(f.id));
  }
  const out = [];
  const seen = new Set([Number(rootId)]);
  const stack = [...(children.get(Number(rootId)) || [])];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue; // a broken parent loop never hangs the listing
    seen.add(id);
    out.push(id);
    stack.push(...(children.get(id) || []));
  }
  return out.sort((a, b) => a - b);
}

/** "Finance / 2026 / Invoices" for a folder id, from [{ id, parent_id, name }]. */
function folderPath(folders, id) {
  const byId = new Map(folders.map((f) => [Number(f.id), f]));
  const names = [];
  const seen = new Set();
  let cur = byId.get(Number(id));
  while (cur && !seen.has(Number(cur.id))) {
    seen.add(Number(cur.id));
    names.unshift(cur.name);
    cur = cur.parent_id === null || cur.parent_id === undefined ? null : byId.get(Number(cur.parent_id));
  }
  return names.join(" / ");
}

module.exports = { isRootId, listScope, descendantIds, folderPath };
