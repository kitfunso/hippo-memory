import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isJsonObject } from '../base/util/json.js';
import { readJsonFile } from './json-file.js';

function hippoPackageFolder(from: string): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      const manifest = readJsonFile(file);
      const name = isJsonObject(manifest) ? manifest.name : undefined;
      if (name !== 'hippo-memory') {
        throw new Error(`${file} names ${String(name)}, not hippo-memory`);
      }
      return dir;
    }
    if (path.dirname(dir) === dir) throw new Error(`no package.json above ${from}`);
  }
}

let found: string | undefined;

export function packageRoot(): string {
  found ??= hippoPackageFolder(path.dirname(fileURLToPath(import.meta.url)));
  return found;
}
