import { rmSync } from 'node:fs';

/**
 * For a folder a process may still hold as its working folder: rmSync gives up at once on that EPERM, so this waits up to 10 s.
 * @param {string} dir
 */
export function removeDirOfWorker(dir) {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 50) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}
