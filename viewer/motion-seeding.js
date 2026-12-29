// Safe updating of bundled sample motions.
//
// Bundled motions are seeded into the user's motions folder. A plain
// "copy only when missing" rule protects user-replaced files, but it
// also means a fixed bundled motion never reaches existing users.
// This module updates a file only when it is provably untouched:
// either its hash matches the hash recorded when we last seeded or
// updated it, or it matches a known hash of a previously shipped
// bundled version. Anything else is treated as the user's own file
// and is never overwritten.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// SHA-256 of every bundled motion version shipped so far, keyed by
// lower-cased file name. Existing users from before hash recording
// have no record file; matching one of these proves their copy is an
// untouched bundled version and may be updated. When a bundled
// motion changes, add the new hash here (keep the old ones).
const KNOWN_BUNDLED_HASHES = {
  'gamemode.fbx': [
    '3c790f69913460d4d32e591f7b64fd917f7a4d2403b463ee90e15efdd69e563b',
  ],
  'greeting.fbx': [
    '0decee142eab94fb31bcb5e726c999423ea84b0734e1c49357d3e4aad1b8dc29',
  ],
  'hanging.fbx': [
    'a973b5e88438768cf51ac2216e2f478829b5c8a4e35e283aac743416a6811c7b',
  ],
  'idle01.fbx': [
    '0d51cda184cc6b5c2d0ae5ccbad722e2a22f23d844c129705249b9b2c35c5829',
  ],
  'idle02.fbx': [
    '84b2e94d3e5c3d62ff6dce72c6e18566c4358582ba054e2cabb07bf170ee101a',
  ],
  'lounge.fbx': [
    'd177a698f847b6b15430d6c0284b025edc1a2d196f839202a60c4e64b518fee8',
  ],
  'peeking.fbx': [
    'fe9dc50dbce0142fe951d5810b9a88bd77ca52541d16cc63aede55e36de33023',
  ],
  'sitting.fbx': [
    '34ad49482c247f25a02ace0afc48dd5144ce314cf3bf0082e77c5faae9369e5e',
  ],
  'thinking.fbx': [
    '566c568111e553d026e7c030ab44992100db2e826e3dc329f60484157d34860c',
  ],
  'yawn.fbx': [
    // Shipped up to v1.7.0; replaced by the refreshed Yawn after that.
    'ad0e6060d92a391dc04c96ddfb062030f908fe32136b47b137999019e2f38e7f',
    '071174309d04131da0f5a29a04a4bd1a9d8195a4036ebfcfb559c2047578c95e',
  ],
};

function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readRecord(recordPath, log) {
  try {
    const parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    const hashes = parsed && typeof parsed === 'object' ? parsed.hashes : null;
    if (!hashes || typeof hashes !== 'object') return {};
    const out = {};
    for (const [name, hash] of Object.entries(hashes)) {
      if (typeof hash === 'string' && /^[0-9a-f]{64}$/i.test(hash)) {
        out[String(name).toLowerCase()] = hash.toLowerCase();
      }
    }
    return out;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      log(`Bundled motion record unreadable, starting fresh: ${err.message}`);
    }
    return {};
  }
}

function writeRecord(recordPath, hashes, log) {
  const tmp = `${recordPath}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ hashes }, null, 2) + '\n');
    fs.renameSync(tmp, recordPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    log(`Bundled motion record could not be saved: ${err.message}`);
  }
}

// Copy src over dst via a temp file in the same folder, verifying the
// copy before the rename so a failure never leaves a broken motion.
function replaceFile(src, dst, expectedHash) {
  const tmp = `${dst}.tmp-${process.pid}`;
  try {
    fs.copyFileSync(src, tmp);
    if (hashFile(tmp) !== expectedHash) {
      throw new Error('copied file hash mismatch');
    }
    fs.renameSync(tmp, dst);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

// Seed missing bundled motions and update untouched ones.
// Returns { seeded, updated, kept } file name lists.
function syncBundledMotions({ sampleDir, destDir, recordPath, knownHashes, log }) {
  const say = typeof log === 'function' ? log : () => {};
  const known = knownHashes || KNOWN_BUNDLED_HASHES;
  const summary = { seeded: [], updated: [], kept: [] };
  let files;
  try {
    files = fs.readdirSync(sampleDir).filter((f) => f.toLowerCase().endsWith('.fbx'));
  } catch (err) {
    say(`Bundled motions not readable: ${err.message}`);
    return summary;
  }
  try { fs.mkdirSync(destDir, { recursive: true }); } catch {}
  const record = readRecord(recordPath, say);
  let recordChanged = false;

  for (const file of files) {
    const key = file.toLowerCase();
    const src = path.join(sampleDir, file);
    const dst = path.join(destDir, file);
    try {
      const bundledHash = hashFile(src);
      if (!fs.existsSync(dst)) {
        replaceFile(src, dst, bundledHash);
        record[key] = bundledHash;
        recordChanged = true;
        summary.seeded.push(file);
        continue;
      }
      const currentHash = hashFile(dst);
      if (currentHash === bundledHash) {
        // Already current; adopt it into the record so a later
        // bundled change can update it.
        if (record[key] !== bundledHash) {
          record[key] = bundledHash;
          recordChanged = true;
        }
        summary.kept.push(file);
        continue;
      }
      const untouched = record[key] === currentHash
        || (known[key] || []).includes(currentHash);
      if (!untouched) {
        // The user's own file. Never overwrite, and leave the record
        // as it is so restoring the bundled copy re-enables updates.
        summary.kept.push(file);
        continue;
      }
      replaceFile(src, dst, bundledHash);
      record[key] = bundledHash;
      recordChanged = true;
      summary.updated.push(file);
      say(`Bundled motion updated: ${file}`);
    } catch (err) {
      say(`Bundled motion ${file} left as-is: ${err.message}`);
      summary.kept.push(file);
    }
  }

  if (recordChanged) writeRecord(recordPath, record, say);
  return summary;
}

module.exports = { KNOWN_BUNDLED_HASHES, hashFile, syncBundledMotions };
