// Preloaded into a spawned CLI: writes the bytes it read of each .jsonl, and how often it opened a hippo.db, to SESSION_READS_DIR.
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const path = require('node:path');
const sqlite = require('node:sqlite');
const { threadId } = require('node:worker_threads');

const { locked = [], goneBeforeStat, goneAfterStat } = JSON.parse(process.env.SESSION_READS_TROUBLE ?? '{}');
const real = { ...fs };
const nameOfFd = new Map();
const seen = { bytes: {}, storeOpens: 0 };
let insideRead = false;

const nameOf = (file) => nameOfFd.get(file) ?? path.basename(String(file));

function add(name, bytes) {
  // readFileSync of a handle calls readSync inside, which would count its bytes twice.
  if (!insideRead && name.endsWith('.jsonl')) seen.bytes[name] = (seen.bytes[name] ?? 0) + bytes;
}

function refuseLocked(file) {
  if (!locked.includes(nameOf(file))) return;
  throw Object.assign(new Error(`EBUSY: resource busy or locked, '${file}'`), { code: 'EBUSY' });
}

fs.openSync = (file, ...rest) => {
  refuseLocked(file);
  const fd = real.openSync(file, ...rest);
  nameOfFd.set(fd, nameOf(file));
  return fd;
};

fs.readSync = (fd, ...rest) => {
  const bytes = real.readSync(fd, ...rest);
  add(nameOf(fd), bytes);
  return bytes;
};

fs.readFileSync = (file, ...rest) => {
  refuseLocked(file);
  const outer = insideRead;
  insideRead = true;
  let data;
  try {
    data = real.readFileSync(file, ...rest);
  } finally {
    insideRead = outer;
  }
  add(nameOf(file), Buffer.byteLength(data));
  return data;
};

fs.readdirSync = (dir, ...rest) => {
  refuseLocked(dir);
  return real.readdirSync(dir, ...rest);
};

fs.statSync = (file, ...rest) => {
  if (nameOf(file) === goneBeforeStat) real.rmSync(file, { force: true });
  const stat = real.statSync(file, ...rest);
  if (nameOf(file) === goneAfterStat) real.rmSync(file);
  return stat;
};

// No session reader uses these today; the whole size keeps a later one from hiding its bytes.
for (const [api, method] of [
  [fs, 'open'],
  [fs, 'readFile'],
  [fs, 'createReadStream'],
  [fs.promises, 'open'],
  [fs.promises, 'readFile'],
]) {
  const original = api[method];
  api[method] = (file, ...rest) => {
    if (nameOf(file).endsWith('.jsonl')) add(nameOf(file), real.statSync(file).size);
    return original.call(api, file, ...rest);
  };
}

sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
  constructor(file, ...rest) {
    super(file, ...rest);
    if (String(file).includes('hippo.db')) seen.storeOpens += 1;
  }
};
syncBuiltinESMExports();

process.on('exit', () => {
  const out = path.join(process.env.SESSION_READS_DIR, `${process.pid}-${threadId}.json`);
  real.writeFileSync(out, JSON.stringify(seen));
});
