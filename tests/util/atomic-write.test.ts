// writeFileAtomic flushes the temp file before the rename and the folder after it (off Windows), and says so when it has to write in place.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeFile, writeFileAtomic } from '../../src/host/atomic-write.js';
import { nameWithSuffix, tempNameFor } from '../../src/host/temp-name.js';
import { errorCode } from '../../src/base/util/log.js';
import { escapeRegex } from '../../src/base/util/escape.js';

const WINDOWS = process.platform === 'win32';
const NEW_TEXT = 'new content';

const tempOf = (target: string): RegExp => new RegExp(String.raw`^${escapeRegex(target)}(\.\d+){3}\.tmp$`);

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-atomic-write-')));
  file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, 'old', 'utf8');
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Step = { op: 'flush file'; bytes: number } | { op: 'flush folder' } | { op: 'rename'; from: string; to: string };

/** Records each flush and rename as it happens, then lets it through. A crash cannot be staged, so the order of the calls is the evidence. */
function recordSteps(): Step[] {
  const steps: Step[] = [];
  const fsync = fs.fsyncSync.bind(fs);
  const rename = fs.renameSync.bind(fs);
  vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    const stat = fs.fstatSync(fd);
    steps.push(stat.isDirectory() ? { op: 'flush folder' } : { op: 'flush file', bytes: stat.size });
    fsync(fd);
  });
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    steps.push({ op: 'rename', from: String(from), to: String(to) });
    rename(from, to);
  });
  syncBuiltinESMExports();
  return steps;
}

/** The lines hippo logged, without the trailing timestamp field. */
function captureLog(): () => string[] {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return () => stderr.mock.calls.map((call) => String(call[0]).replace(/ ts=\S+.*$/s, ''));
}

// On Windows, Node before 24.14 leaves the accented ones when rmSync is asked.
describe.each(['plain', 'José ñ', '李'])('removeFile in a folder named %s', (name) => {
  it('deletes the file, takes a missing one as done and throws for a folder', () => {
    const folder = path.join(dir, name);
    const target = path.join(folder, 'note.md');
    fs.mkdirSync(folder);
    fs.writeFileSync(target, 'text to forget');

    removeFile(target);
    expect(fs.readdirSync(folder)).toEqual([]);

    expect(() => removeFile(target)).not.toThrow();
    expect(() => removeFile(folder)).toThrow(/EPERM|EISDIR/);
  });
});

describe('tempNameFor', () => {
  it('keeps the folder part of the target as given, so a dot-dot after a symlink is not folded away', () => {
    const target = `${dir}${path.sep}linked${path.sep}..${path.sep}settings.json`;
    expect(tempNameFor(target).startsWith(`${target}.`)).toBe(true);
  });

  it('keeps the name within 255 bytes for a long target and keeps its ending', () => {
    const target = path.join(dir, `${'a'.repeat(250)}.cursor.json`);
    const name = path.basename(tempNameFor(target));
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name).toMatch(/\.cursor\.json(\.\d+){3}\.tmp$/);
  });

  it('throws a clear error, instead of looping, for a suffix that leaves no room for the hash', () => {
    const target = path.join(dir, 'a'.repeat(250));
    expect(() => nameWithSuffix(target, `.${'x'.repeat(248)}`)).toThrow(/leaves no room/);
  });

  it('counts the 255-byte bound in bytes, so a name of multibyte characters stays within it', () => {
    const target = path.join(dir, `${'\u00e9'.repeat(125)}.json`);
    const name = path.basename(tempNameFor(target));
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name).toMatch(/\.json(\.\d+){3}\.tmp$/);
  });
});

describe('writeFileAtomic through the rename path', () => {
  it('flushes the whole temp file before the rename, then the folder where the platform can', () => {
    const steps = recordSteps();
    const logged = captureLog();

    writeFileAtomic(file, NEW_TEXT);

    const expected: Step[] = [
      { op: 'flush file', bytes: Buffer.byteLength(NEW_TEXT) },
      { op: 'rename', from: expect.stringMatching(tempOf(file)), to: file },
    ];
    if (!WINDOWS) expected.push({ op: 'flush folder' });
    expect(steps).toEqual(expected);
    expect(fs.readFileSync(file, 'utf8')).toBe(NEW_TEXT);
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
    expect(logged()).toEqual([]);
  });

  it('flushes a file it creates, too', () => {
    const steps = recordSteps();
    const created = path.join(dir, 'nested', 'new.json');

    writeFileAtomic(created, NEW_TEXT);

    expect(steps.slice(0, 2)).toEqual([
      { op: 'flush file', bytes: Buffer.byteLength(NEW_TEXT) },
      { op: 'rename', from: expect.stringMatching(tempOf(created)), to: created },
    ]);
    expect(fs.readFileSync(created, 'utf8')).toBe(NEW_TEXT);
  });

  it('a temp file that cannot be flushed fails the write and leaves the old content and no temp file', () => {
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
    });
    syncBuiltinESMExports();

    expect(() => writeFileAtomic(file, NEW_TEXT)).toThrow(/EIO/);

    expect(fs.readFileSync(file, 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
  });

  it.skipIf(WINDOWS)('a folder that cannot be flushed is a warning, and the new content still lands', () => {
    const fsync = fs.fsyncSync.bind(fs);
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error('EINVAL: invalid argument, fsync'), { code: 'EINVAL' });
      }
      fsync(fd);
    });
    syncBuiltinESMExports();
    const logged = captureLog();

    writeFileAtomic(file, NEW_TEXT);

    expect(fs.readFileSync(file, 'utf8')).toBe(NEW_TEXT);
    expect(logged()).toEqual([
      `[hippo] warn: could not flush the folder ${dir} to disk after replacing a file in it: EINVAL: invalid argument, fsync`,
    ]);
  });
});

describe('writeFileAtomic when the platform refuses the rename', () => {
  it('writes in place and logs one warning that names the file and says the write was not atomic', () => {
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' });
    });
    syncBuiltinESMExports();
    const logged = captureLog();

    writeFileAtomic(file, NEW_TEXT);

    expect(fs.readFileSync(file, 'utf8')).toBe(NEW_TEXT);
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
    expect(logged()).toEqual([
      `[hippo] warn: ${file} could not be replaced by a rename (EXDEV), so it is written in place: not atomic, a crash mid-write can leave it truncated`,
    ]);
  });
});

describe('writeFileAtomic when the in-place write fails too', () => {
  /** Refuses the rename, so the write falls back to in place, then fails that write with `error`. */
  function failInPlace(error: Error): void {
    const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' });
    });
    vi.spyOn(fs, 'writeFileSync').mockImplementation((dest, data, options) => {
      if (dest === file) throw error;
      write(dest, data, options);
    });
    syncBuiltinESMExports();
    captureLog();
  }

  it('throws an error that keeps the code, errno and syscall of the one it wraps', () => {
    const cause = Object.assign(new Error('EBUSY: resource busy or locked, open'), {
      code: 'EBUSY',
      errno: -4082,
      syscall: 'open',
    });
    failInPlace(cause);

    expect(() => writeFileAtomic(file, NEW_TEXT)).toThrow(
      expect.objectContaining({ code: 'EBUSY', errno: -4082, syscall: 'open', cause }),
    );
  });

  it('adds no code when the error it wraps has none, so errorCode still reads no errno', () => {
    failInPlace(new Error('the disk went away'));
    let thrown: unknown;
    try {
      writeFileAtomic(file, NEW_TEXT);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(errorCode(thrown)).toBe('');
  });
});

describe.skipIf(WINDOWS || process.getuid?.() === 0)('writeFileAtomic over a read-only file', () => {
  beforeEach(() => {
    fs.chmodSync(file, 0o444);
  });

  it('refuses it, as the in-place write did, and leaves it as it was', () => {
    expect(() => writeFileAtomic(file, NEW_TEXT, { inPlace: false })).toThrow(/EACCES/);

    expect(fs.readFileSync(file, 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
  });

  it('replaces it by rename when asked, keeps its mode and leaves no temp file', () => {
    writeFileAtomic(file, NEW_TEXT, { inPlace: false, replaceReadOnly: true });

    expect(fs.readFileSync(file, 'utf8')).toBe(NEW_TEXT);
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('444');
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
  });
});

describe.runIf(WINDOWS)('writeFileAtomic on Windows', () => {
  it('lands over a writable file that another writer is replacing, where a look for write access throws', () => {
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM: operation not permitted, access'), { code: 'EPERM' });
    });
    syncBuiltinESMExports();

    writeFileAtomic(file, NEW_TEXT, { inPlace: false });

    expect(fs.readFileSync(file, 'utf8')).toBe(NEW_TEXT);
  });

  it('still refuses a read-only file and leaves it as it was', () => {
    fs.chmodSync(file, 0o444);
    try {
      expect(() => writeFileAtomic(file, NEW_TEXT)).toThrow(
        expect.objectContaining({ code: 'EPERM', syscall: 'access' }),
      );
      expect(fs.readFileSync(file, 'utf8')).toBe('old');
      expect(fs.readdirSync(dir)).toEqual(['settings.json']);
    } finally {
      fs.chmodSync(file, 0o666);
    }
  });
});

describe('writeFileAtomic with bytes, a create mode and no write in place', () => {
  it.skipIf(WINDOWS)('creates a new file from bytes with the mode it is given', () => {
    const created = path.join(dir, 'graph.bin');

    writeFileAtomic(created, Uint8Array.from([1, 2, 255]), { durable: false, mode: 0o600 });

    expect([...fs.readFileSync(created)]).toEqual([1, 2, 255]);
    expect((fs.statSync(created).mode & 0o777).toString(8)).toBe('600');
  });

  it('throws a refused rename and leaves the old content, no temp file and no log line', () => {
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
    });
    syncBuiltinESMExports();
    const logged = captureLog();

    expect(() => writeFileAtomic(file, Uint8Array.from([7]), { inPlace: false })).toThrow(/EBUSY/);

    expect(fs.readFileSync(file, 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
    expect(logged()).toEqual([]);
  });
});
