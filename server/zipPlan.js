"use strict";

/**
 * Empty folders of a Data Warrior zip ("Download all" / selection download).
 *
 * A folder is empty when neither it nor any of its sub-folders holds a file.
 * Only the deepest folders are returned: a directory entry for "A/B" already
 * creates "A" when the zip is extracted.
 *
 * @param {string[]} dirs  paths of the folders in the zip
 * @param {string[]} fileNames  entry names of the files in the zip
 * @returns {string[]} directory entry names (no trailing slash)
 */
function emptyFolders(dirs, fileNames) {
  const occupied = new Set(); // every folder with something below it (lower case)
  const addParents = (path) => {
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) occupied.add(path.slice(0, i).toLowerCase());
  };
  for (const name of fileNames) addParents(name);
  for (const path of dirs) addParents(path);

  const files = new Set(fileNames.map((n) => n.toLowerCase()));
  const seen = new Set();
  const out = [];
  for (const path of dirs) {
    const key = path.toLowerCase();
    if (occupied.has(key) || seen.has(key)) continue;
    seen.add(key);
    // A selected file may have the same name as an empty folder: both must extract.
    let name = path;
    for (let n = 2; files.has(name.toLowerCase()); n++) name = `${path} (${n})`;
    out.push(name);
  }
  return out;
}

module.exports = { emptyFolders };
