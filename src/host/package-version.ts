// Reads the package's own package.json, found from src/host/package-root.ts.
import * as path from 'node:path';
import { packageRoot } from './package-root.js';
import { isJsonObject, isJsonString } from '../base/util/json.js';
import { readJsonFile } from './json-file.js';

/** The `version` of the package's own package.json; throws when the file holds none, which npm
 * refuses to pack. */
export function readPackageVersion(): string {
  const root = packageRoot();
  const manifest = readJsonFile(path.join(root, 'package.json'));
  const version = isJsonObject(manifest) ? manifest.version : undefined;
  if (!isJsonString(version)) {
    throw new Error(`${root}/package.json has no string "version"`);
  }
  return version;
}
