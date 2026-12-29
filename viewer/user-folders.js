// User-editable folders (motions / timer / fureai).
//
// Packaged builds used to keep these under <install>\resources\, but
// when the app is installed into Program Files a normal user cannot
// write there, so seeding the bundled motions/voices silently failed
// and no motion loaded at all (v1.8.0 bug). They now live under
// userData, which is always writable. Files left in the old
// resources folders are migrated by copying only the ones missing
// at the new location; the old location is never modified.
'use strict';

const fs = require('fs');
const path = require('path');

const KINDS = ['motions', 'timer', 'fureai'];

// baseDir: userData when packaged, repo root in dev.
function userFolderDirs(baseDir) {
  const dirs = {};
  for (const kind of KINDS) dirs[kind] = path.join(baseDir, kind);
  return dirs;
}

function ensureDir(dir, log) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    return true;
  } catch (err) {
    if (log) log(`Could not create folder ${dir}: ${err.message}`);
    return false;
  }
}

// Copy every file in srcDir that does not exist yet in dstDir.
// Never overwrites, never deletes from srcDir. Returns copied names.
function copyMissingFiles(srcDir, dstDir, log) {
  const say = typeof log === 'function' ? log : () => {};
  const copied = [];
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      say(`Could not read folder ${srcDir}: ${err.message}`);
    }
    return copied;
  }
  if (!ensureDir(dstDir, say)) return copied;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    try {
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      copied.push(entry.name);
    } catch (err) {
      // Already there is the normal case, not a failure.
      if (err && err.code === 'EEXIST') continue;
      say(`Could not copy ${src} to ${dst}: ${err.message}`);
    }
  }
  return copied;
}

// Migrate each kind from legacy base folders (e.g. the old
// <install>\resources) into the new user folders.
function migrateLegacyFolders(legacyBaseDirs, dirs, log) {
  const say = typeof log === 'function' ? log : () => {};
  for (const base of legacyBaseDirs || []) {
    if (!base) continue;
    for (const kind of KINDS) {
      const copied = copyMissingFiles(path.join(base, kind), dirs[kind], say);
      if (copied.length) {
        say(`Migrated ${kind} from ${path.join(base, kind)}: ${copied.join(', ')}`);
      }
    }
  }
}

module.exports = { KINDS, userFolderDirs, ensureDir, copyMissingFiles, migrateLegacyFolders };
