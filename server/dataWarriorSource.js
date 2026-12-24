"use strict";

/**
 * Data Warrior as an upload source.
 *
 * Every module upload (Data Karyawan bulk, Insentif, Master Data import, 3PL
 * Loader, bulk folders, Volume LPB, Number Rechecking) can take its file either
 * from the user's computer ({ name, data(base64) }, unchanged) or from Data
 * Warrior: { source: "data_warrior", fileId }. A reference is resolved HERE,
 * on the server, with the same rules as a download:
 *
 *   - the file exists and is not deleted;
 *   - the user may download it (folder permission can_download, nearest grant
 *     wins; Super Admin bypasses — server/permissions.js);
 *   - extension allowed for the module (same list as the local upload);
 *   - size ≤ the module's limit, checked on the stored size BEFORE reading and
 *     again while reading (the stream is cut past the limit).
 *
 * The bytes then go through the module's own decoder / parser exactly like a
 * local file. The browser never gets an R2 URL or key. Every resolution is
 * audited as file.used_as_input (Data Warrior), and the module's own audit
 * rows of the same request carry file_source (local / data_warrior) — see
 * server/audit.js.
 */

const r2 = require("./r2");
const { query } = require("./db");
const { computeFolderPermissions, getRolesById, getPermissionsForChain } = require("./permissions");

const MB = 1024 * 1024;

class SourceError extends Error {
  constructor(message, status, code, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

/** ".xlsx,.xls" / ["xlsx", "xls"] → ["xlsx", "xls"] (lower case, no dot). */
function extList(exts) {
  const list = Array.isArray(exts) ? exts : String(exts || "").split(",");
  return [...new Set(list.map((e) => String(e).trim().toLowerCase().replace(/^\./, "")).filter((e) => /^[a-z0-9]{1,10}$/.test(e)))];
}

const extOf = (name) => {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(String(name || ""));
  return m ? m[1].toLowerCase() : "";
};

/** True when the body field is a Data Warrior reference. */
const isReference = (v) => Boolean(v && typeof v === "object" && v.source === "data_warrior");

function fileIdOf(v) {
  const id = Number(v && v.fileId);
  if (!Number.isInteger(id) || id <= 0) throw new SourceError("Choose a file from Data Warrior.", 400, "DW_FILE_REQUIRED");
  return id;
}

// ---------------------------------------------------------------------------
// Folder access (one query for the folders, one for the permission rows)
// ---------------------------------------------------------------------------

/** { folders: Map(id → {id, parent_id, name}), perms(id) → caps, path(id) → "A / B" } */
async function folderAccess(user) {
  const rows = await query("SELECT id, parent_id, name FROM storage_folders WHERE deleted_at IS NULL");
  const folders = new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), parent_id: r.parent_id === null ? null : Number(r.parent_id), name: r.name }]));
  const chainOf = (id) => {
    const chain = [];
    const seen = new Set();
    let cur = Number(id);
    while (cur && folders.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      cur = folders.get(cur).parent_id;
    }
    return chain;
  };
  const [rolesById, permRows] = await Promise.all([getRolesById(), folders.size ? getPermissionsForChain([...folders.keys()]) : []]);
  const cache = new Map();
  const perms = (id) => {
    if (!cache.has(id)) {
      const chain = chainOf(id);
      cache.set(id, chain.length ? computeFolderPermissions(user.roles || [], chain, permRows, rolesById) : null);
    }
    return cache.get(id);
  };
  const path = (id) => chainOf(id).reverse().map((f) => folders.get(f).name).join(" / ");
  return { folders, perms, path };
}

// ---------------------------------------------------------------------------
// Picker listing
// ---------------------------------------------------------------------------

const SORTS = { updated: "fl.updated_at", name: "fl.file_name", size: "fl.file_size" };

/**
 * Files the user may download, for the picker. Filters: search (name / folder),
 * folderId (the folder and its sub-folders), from / to (updated, YYYY-MM-DD),
 * maxMb, exts + compatibleOnly. Each file says whether its format fits the
 * module (compatible) and whether it is under the module's size limit.
 */
async function listFiles(user, q = {}) {
  const exts = extList(q.exts);
  const maxBytes = Number(q.maxBytes) > 0 ? Number(q.maxBytes) : null;
  const page = Math.max(1, Math.floor(Number(q.page)) || 1);
  const pageSize = Math.min(50, Math.max(1, Math.floor(Number(q.pageSize)) || 20));
  const access = await folderAccess(user);
  let allowed = [...access.folders.keys()].filter((id) => {
    const p = access.perms(id);
    return p && p.can_view && p.can_download;
  });
  const folderOptions = allowed.map((id) => ({ id, path: access.path(id) })).sort((a, b) => a.path.localeCompare(b.path));
  const folderId = Number(q.folderId);
  if (Number.isInteger(folderId) && folderId > 0) {
    const inTree = (id) => {
      let cur = id;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        if (cur === folderId) return true;
        seen.add(cur);
        cur = access.folders.has(cur) ? access.folders.get(cur).parent_id : null;
      }
      return false;
    };
    allowed = allowed.filter(inTree);
  }
  const empty = { files: [], total: 0, page, pageSize, folders: folderOptions };
  if (!allowed.length) return empty;

  const where = [`fl.deleted_at IS NULL`, `fl.folder_id IN (${allowed.map(() => "?").join(",")})`];
  const params = [...allowed];
  const search = String(q.search || "").trim().slice(0, 100);
  if (search) {
    const term = `%${search.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    where.push("(fl.file_name LIKE ? OR fl.original_name LIKE ?)");
    params.push(term, term);
  }
  if (exts.length && q.compatibleOnly !== false && String(q.compatibleOnly) !== "0") {
    where.push(`LOWER(fl.file_extension) IN (${exts.map(() => "?").join(",")})`);
    params.push(...exts);
  }
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
  if (day(q.from)) {
    where.push("fl.updated_at >= ?");
    params.push(`${day(q.from)} 00:00:00`);
  }
  if (day(q.to)) {
    where.push("fl.updated_at <= ?");
    params.push(`${day(q.to)} 23:59:59`);
  }
  const maxMb = Number(q.maxMb);
  if (maxMb > 0) {
    where.push("fl.file_size <= ?");
    params.push(Math.round(maxMb * MB));
  }
  const sql = where.join(" AND ");
  const [{ total }] = await query(`SELECT COUNT(*) AS total FROM storage_files fl WHERE ${sql}`, params);
  const sortCol = SORTS[q.sort] || SORTS.updated;
  const dir = q.dir === "asc" || q.dir === "desc" ? q.dir.toUpperCase() : q.sort === "name" ? "ASC" : "DESC";
  const rows = await query(
    `SELECT fl.id, fl.folder_id, fl.file_name, fl.file_extension, fl.file_size, fl.updated_at, u.full_name AS uploaded_by_name
       FROM storage_files fl LEFT JOIN users u ON u.id = fl.uploaded_by
      WHERE ${sql} ORDER BY ${sortCol} ${dir}, fl.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );
  return {
    files: rows.map((r) => fileRow(r, access, exts, maxBytes)),
    total: Number(total),
    page,
    pageSize,
    folders: folderOptions,
  };
}

/**
 * One folder level, for the picker's file manager (same pattern as the Data
 * Warrior Move dialog): breadcrumb from Root, the sub-folders that lead to a
 * file the user may download (the folder itself or a descendant has can_view +
 * can_download — nothing else is listed), and the files of this folder when
 * the user may download from it. folderId empty = Root (top folders, no files).
 * Files take the same flags / filters / sort / paging as listFiles.
 */
async function browseFolder(user, q = {}) {
  const exts = extList(q.exts);
  const maxBytes = Number(q.maxBytes) > 0 ? Number(q.maxBytes) : null;
  const page = Math.max(1, Math.floor(Number(q.page)) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(q.pageSize)) || 50));
  const access = await folderAccess(user);
  const downloadable = (id) => {
    const p = access.perms(id);
    return Boolean(p && p.can_view && p.can_download);
  };
  // Folders on the way to a downloadable one (itself included).
  const reachable = new Set();
  for (const id of access.folders.keys()) {
    if (!downloadable(id)) continue;
    let cur = id;
    const seen = new Set();
    while (cur && access.folders.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      reachable.add(cur);
      cur = access.folders.get(cur).parent_id;
    }
  }

  const wanted = Number(q.folderId);
  const folderId = Number.isInteger(wanted) && wanted > 0 ? wanted : null;
  if (folderId !== null && !reachable.has(folderId)) {
    throw new SourceError("You do not have access to this Data Warrior folder.", 403, "DW_FORBIDDEN");
  }

  const breadcrumb = [];
  if (folderId !== null) {
    let cur = folderId;
    const seen = new Set();
    while (cur && access.folders.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      breadcrumb.unshift({ id: cur, name: access.folders.get(cur).name });
      cur = access.folders.get(cur).parent_id;
    }
  }

  const childIds = [...reachable].filter((id) => access.folders.get(id).parent_id === folderId);
  const compatibleOnly = exts.length && q.compatibleOnly !== false && String(q.compatibleOnly) !== "0";
  const extWhere = compatibleOnly ? ` AND LOWER(fl.file_extension) IN (${exts.map(() => "?").join(",")})` : "";
  const extParams = compatibleOnly ? exts : [];

  // Sub-folder details: updated time + how many usable files sit directly inside.
  let folderRows = [];
  if (childIds.length) {
    const marks = childIds.map(() => "?").join(",");
    const [meta, counts] = await Promise.all([
      query(`SELECT id, updated_at FROM storage_folders WHERE id IN (${marks})`, childIds),
      query(
        `SELECT fl.folder_id, COUNT(*) AS n FROM storage_files fl WHERE fl.deleted_at IS NULL AND fl.folder_id IN (${marks})${extWhere} GROUP BY fl.folder_id`,
        [...childIds, ...extParams]
      ),
    ]);
    const updated = new Map(meta.map((r) => [Number(r.id), r.updated_at]));
    const count = new Map(counts.map((r) => [Number(r.folder_id), Number(r.n)]));
    folderRows = childIds
      .map((id) => ({
        id,
        name: access.folders.get(id).name,
        updatedAt: updated.get(id) || null,
        fileCount: downloadable(id) ? count.get(id) || 0 : 0,
        hasSubfolders: [...reachable].some((c) => access.folders.get(c).parent_id === id),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  const out = {
    folder: folderId === null ? null : { id: folderId, name: access.folders.get(folderId).name, path: access.path(folderId), canDownload: downloadable(folderId) },
    breadcrumb,
    folders: folderRows,
    files: [],
    total: 0,
    page,
    pageSize,
  };
  if (folderId === null || !downloadable(folderId)) return out;

  const where = ["fl.deleted_at IS NULL", "fl.folder_id = ?"];
  const params = [folderId];
  if (compatibleOnly) {
    where.push(`LOWER(fl.file_extension) IN (${exts.map(() => "?").join(",")})`);
    params.push(...exts);
  }
  const search = String(q.search || "").trim().slice(0, 100);
  if (search) {
    const term = `%${search.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    where.push("(fl.file_name LIKE ? OR fl.original_name LIKE ?)");
    params.push(term, term);
  }
  const sql = where.join(" AND ");
  const [{ total }] = await query(`SELECT COUNT(*) AS total FROM storage_files fl WHERE ${sql}`, params);
  const sortCol = SORTS[q.sort] || SORTS.name;
  const dir = q.dir === "asc" || q.dir === "desc" ? q.dir.toUpperCase() : (q.sort || "name") === "name" ? "ASC" : "DESC";
  const rows = await query(
    `SELECT fl.id, fl.folder_id, fl.file_name, fl.file_extension, fl.file_size, fl.updated_at, u.full_name AS uploaded_by_name
       FROM storage_files fl LEFT JOIN users u ON u.id = fl.uploaded_by
      WHERE ${sql} ORDER BY ${sortCol} ${dir}, fl.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );
  out.files = rows.map((r) => fileRow(r, access, exts, maxBytes));
  out.total = Number(total);
  return out;
}

function fileRow(r, access, exts, maxBytes) {
  const ext = String(r.file_extension || extOf(r.file_name)).toLowerCase().replace(/^\./, "");
  const size = Number(r.file_size) || 0;
  return {
    id: Number(r.id),
    name: r.file_name,
    ext,
    size,
    updatedAt: r.updated_at,
    folderId: Number(r.folder_id),
    folderPath: access.path(Number(r.folder_id)),
    uploadedBy: r.uploaded_by_name || null,
    compatible: !exts.length || exts.includes(ext),
    withinLimit: !maxBytes || size <= maxBytes,
  };
}

// ---------------------------------------------------------------------------
// Resolving one reference
// ---------------------------------------------------------------------------

/** The file row after every check (no bytes read yet). */
async function authorizeFile(user, fileId, { exts, maxBytes }) {
  const rows = await query("SELECT id, folder_id, file_name, file_extension, file_size, mime_type, object_key FROM storage_files WHERE id = ? AND deleted_at IS NULL", [fileId]);
  const file = rows[0];
  if (!file) throw new SourceError("The Data Warrior file no longer exists.", 404, "DW_FILE_NOT_FOUND");
  const access = await folderAccess(user);
  const perms = access.perms(Number(file.folder_id));
  if (!perms || !perms.can_view || !perms.can_download) {
    throw new SourceError("You do not have access to this Data Warrior file.", 403, "DW_FORBIDDEN");
  }
  const allowed = extList(exts);
  const ext = extOf(file.file_name) || String(file.file_extension || "").toLowerCase().replace(/^\./, "");
  if (allowed.length && !allowed.includes(ext)) {
    throw new SourceError(`This module accepts ${allowed.map((e) => "." + e).join(", ")} files.`, 400, "DW_FILE_TYPE", { allowed });
  }
  if (maxBytes && Number(file.file_size) > maxBytes) {
    throw new SourceError(`The Data Warrior file is larger than ${Math.round(maxBytes / MB)} MB.`, 413, "DW_FILE_TOO_LARGE", { maxMb: Math.round(maxBytes / MB) });
  }
  return { ...file, ext, folderPath: access.path(Number(file.folder_id)) };
}

async function objectStream(objectKey) {
  try {
    return await r2.getObjectStream(objectKey);
  } catch (err) {
    if (err && (err.name === "NoSuchKey" || (err.$metadata && err.$metadata.httpStatusCode === 404))) {
      throw new SourceError("The Data Warrior file no longer exists.", 404, "DW_FILE_NOT_FOUND");
    }
    throw new SourceError("Data Warrior storage is not available right now. Try again.", 503, "DW_UNAVAILABLE");
  }
}

/** Reads the object into memory, refusing it past maxBytes (small module files only). */
async function readBuffer(file, maxBytes) {
  const body = await objectStream(file.object_key);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.length;
      if (maxBytes && size > maxBytes) {
        if (typeof body.destroy === "function") body.destroy();
        throw new SourceError(`The Data Warrior file is larger than ${Math.round(maxBytes / MB)} MB.`, 413, "DW_FILE_TOO_LARGE", { maxMb: Math.round(maxBytes / MB) });
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  } catch (err) {
    if (err instanceof SourceError) throw err;
    throw new SourceError("Data Warrior storage is not available right now. Try again.", 503, "DW_UNAVAILABLE");
  }
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new SourceError("The Data Warrior file is empty.", 400, "DW_FILE_EMPTY");
  return buffer;
}

/** Audit: a Data Warrior file was read as input of a module (lazy require: audit → db). */
function auditUse(req, file, moduleKey) {
  const { logAudit } = require("./audit");
  return logAudit({
    req,
    action: "file.used_as_input",
    entityType: "file",
    entityId: Number(file.id),
    metadata: { file_name: file.file_name, file_size: Number(file.file_size) || 0, folder: file.folderPath, used_by: moduleKey },
  }).catch(() => {});
}

/** { name, buffer, file } of a reference (every check above + audit). */
async function readReference(req, ref, opts) {
  const file = await authorizeFile(req.user, fileIdOf(ref), opts);
  const buffer = await readBuffer(file, opts.maxBytes);
  await auditUse(req, file, opts.module);
  return { name: String(file.file_name).slice(0, 200), buffer, file };
}

/** Readable stream of a reference (large files: Volume LPB), after every check + audit. */
async function streamReference(req, ref, opts) {
  const file = await authorizeFile(req.user, fileIdOf(ref), opts);
  const stream = await objectStream(file.object_key);
  await auditUse(req, file, opts.module);
  return { name: String(file.file_name).slice(0, 200), size: Number(file.file_size) || 0, stream, file };
}

function fail(res, err) {
  return res.status(err.status || 500).json({
    ok: false,
    code: err.code,
    message: err.message,
    ...(err.details ? { details: err.details } : {}),
  });
}

/**
 * Middleware for JSON upload routes: every listed body field that is a Data
 * Warrior reference becomes { name, data(base64) } — the route's own decoder
 * then applies its usual checks. req.fileSources records the source of every
 * file field (read by logAudit). opts: { module, exts, maxBytes }.
 */
function resolveBody(fields, opts) {
  const list = Array.isArray(fields) ? fields : [fields];
  return async (req, res, next) => {
    try {
      const body = req.body || {};
      const sources = {};
      for (const f of list) {
        const v = body[f];
        if (isReference(v)) {
          const out = await readReference(req, v, opts);
          body[f] = { name: out.name, data: out.buffer.toString("base64") };
          sources[f] = { source: "data_warrior", file_id: Number(out.file.id), file_name: out.name };
        } else if (v && typeof v === "object" && typeof v.data === "string") {
          sources[f] = { source: "local", file_name: String(v.name || "").slice(0, 200) };
        }
      }
      if (Object.keys(sources).length) req.fileSources = { ...(req.fileSources || {}), ...sources };
      return next();
    } catch (err) {
      if (err instanceof SourceError) return fail(res, err);
      return next(err);
    }
  };
}

/** Compact audit value of req.fileSources: "local" / "data_warrior" or per field. */
function fileSourceOf(req) {
  const s = req && req.fileSources;
  if (!s) return null;
  const entries = Object.entries(s);
  if (!entries.length) return null;
  if (entries.length === 1) {
    const [, v] = entries[0];
    return v.source === "data_warrior" ? { source: v.source, file_id: v.file_id, file_name: v.file_name } : { source: v.source };
  }
  const out = {};
  for (const [k, v] of entries) out[k] = v.source === "data_warrior" ? { source: v.source, file_id: v.file_id, file_name: v.file_name } : { source: v.source };
  return out;
}

module.exports = {
  MB,
  SourceError,
  extList,
  extOf,
  isReference,
  listFiles,
  browseFolder,
  authorizeFile,
  readReference,
  streamReference,
  resolveBody,
  fileSourceOf,
  fail,
};
