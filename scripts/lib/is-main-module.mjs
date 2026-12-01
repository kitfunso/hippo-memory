import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NO_SUCH_ENTRY = new Set(['ENOENT', 'ENOTDIR', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE']);

export function isMainModule(moduleUrl, entry = process.argv[1]) {
  let entryPath;
  try {
    entryPath = realpathSync.native(entry);
  } catch (err) {
    if (NO_SUCH_ENTRY.has(err.code)) return false;
    throw err;
  }
  return entryPath === realpathSync.native(fileURLToPath(moduleUrl));
}
