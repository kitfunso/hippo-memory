// Preload: says in RANK_GUARD_FILE whether the call loaded the model's native library.
import { writeFileSync } from 'node:fs';

const file = process.env.RANK_GUARD_FILE;
let loaded = false;
const dlopen = process.dlopen;
process.dlopen = function (module, name, ...rest) {
  if (String(name).includes('onnxruntime')) loaded = true;
  return dlopen.call(this, module, name, ...rest);
};
if (file) process.on('exit', () => writeFileSync(file, loaded ? 'model' : 'words'));
