// Resolve a motion slot (e.g. Idle01) to a file in the motions
// folder. A slot can be filled by an FBX (Mixamo / Blender), a
// VRMA (VRM Animation) or a VMD (MMD motion) file with the same
// base name. VRMA and VMD both win over FBX for the reason below.
//
// When both exist the VRMA wins: the bundled FBX motions are seeded
// into the folder on first run, so an FBX is almost always present,
// and preferring it would make a VRMA the user placed on purpose
// never play. Deleting the VRMA brings the FBX back. Name variants
// are tried in order (Idle01 before the legacy Idle), each variant
// checking .vrma before .fbx.
'use strict';

const fs = require('fs');
const path = require('path');

const MOTION_EXTENSIONS = ['.vrma', '.vmd', '.fbx'];

// names: base names without extension, in priority order.
// Returns the full path of the first existing file, or null.
function resolveMotionFile(dir, names, existsSync = fs.existsSync) {
  for (const name of names) {
    for (const ext of MOTION_EXTENSIONS) {
      const file = path.join(dir, name + ext);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

module.exports = { MOTION_EXTENSIONS, resolveMotionFile };
