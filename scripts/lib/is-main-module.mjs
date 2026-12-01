import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMainModule(moduleUrl, entry = process.argv[1]) {
  let entryPath;
  try {
    entryPath = realpathSync.native(entry);
  } catch {
    return false;
  }
  return entryPath === realpathSync.native(fileURLToPath(moduleUrl));
}
