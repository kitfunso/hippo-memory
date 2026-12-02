// Memory surfaces (prereg 104, 114): hashed into the run ledger before each session, copied aside, put back on a retry.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { instructionSnapshot } from './workspace.mjs';
import { appendLine } from './run-state.mjs';

/** Every surface a retry restores; `instructions` is restored by restoreInstructions from memory. */
export const RESTORABLE = ['autoMemory', 'userInstructions', 'codexMemories', 'codexInstructions', 'hippoGlobal', 'hippoWork'];
/** Snapshotted and restored but never read as memory: Codex's own state, which G3 scans by an allowlist (E6 plan R10). */
export const RESTORE_ONLY = ['codexState'];
const SNAPSHOT = [...RESTORABLE, ...RESTORE_ONLY];
// Left out of codexState: the login, the other surfaces, past sessions, and Codex's logs, caches and locks (plan R10).
const NOT_STATE = /^(?:auth\.json.*|memories|sessions|archived_sessions|history\.jsonl|session_index\.jsonl|log|logs_.*\.sqlite.*|cache|models_cache\.json|tmp|process_manager|cap_sid|.*-locks|agents(?:\.override)?\.md)$/i;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const relOf = (run, abs) => path.relative(run.dirs.root, abs).split(path.sep).join('/');
const lexists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const errCode = (err) => err.code ?? 'EIO';
export const cellName = (run, t) => `${run.s.id} ${t.id} ${run.arm} seed${run.seed}`;

/** stat through links; undefined for a dangling link or a loop, which hold nothing to read; any other error throws. */
export function followStat(abs) {
  try {
    return fs.statSync(abs, { throwIfNoEntry: false });
  } catch (err) {
    if (err.code === 'ELOOP') return undefined;
    throw err;
  }
}

/** Each surface's roots now, as `{name, abs, linked}`; a root may be absent, so a restore deletes what the attempt made there. */
function surfaceRoots(run) {
  const { claudeConfig, codexHome, hippoHome, work } = run.dirs;
  const projects = path.join(claudeConfig, 'projects');
  const entries = fs.existsSync(projects) ? fs.readdirSync(projects, { withFileTypes: true }) : [];
  // Claude Code loads the memory under a linked project folder too; `linked` keeps a retry from copying or deleting through it.
  const linked = new Set(entries.filter((e) => e.isSymbolicLink() && followStat(path.join(projects, e.name))?.isDirectory()).map((e) => e.name));
  const folders = entries.filter((e) => e.isDirectory() || linked.has(e.name)).map((e) => e.name).sort();
  return {
    autoMemory: folders.map((name) => ({ name, abs: path.join(projects, name, 'memory'), linked: linked.has(name) })),
    userInstructions: [{ name: 'CLAUDE.md', abs: path.join(claudeConfig, 'CLAUDE.md') }, { name: 'rules', abs: path.join(claudeConfig, 'rules') }],
    codexMemories: [{ name: 'memories', abs: path.join(codexHome, 'memories') }],
    codexInstructions: ['AGENTS.md', 'AGENTS.override.md'].map((name) => ({ name, abs: path.join(codexHome, name) })),
    codexState: (fs.existsSync(codexHome) ? fs.readdirSync(codexHome) : []).filter((name) => !NOT_STATE.test(name)).sort().map((name) => ({ name, abs: path.join(codexHome, name) })),
    hippoGlobal: [{ name: 'hippo-home', abs: hippoHome }],
    hippoWork: [{ name: '.hippo', abs: path.join(work, '.hippo') }],
  };
}

/** Files under `abs`, never following a link; a read error is kept on its entry, never thrown. */
function walk(run, abs, out) {
  let st;
  try {
    st = fs.lstatSync(abs, { throwIfNoEntry: false });
  } catch (err) {
    out.push({ path: relOf(run, abs), error: errCode(err) });
    return out;
  }
  if (!st) return out;
  try {
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) walk(run, path.join(abs, name), out);
    } else if (st.isSymbolicLink()) {
      out.push({ path: relOf(run, abs), sha256: sha256(fs.readlinkSync(abs)), size: st.size, link: true });
    } else {
      const bytes = fs.readFileSync(abs);
      out.push({ path: relOf(run, abs), sha256: sha256(bytes), size: bytes.length });
    }
  } catch (err) {
    out.push({ path: relOf(run, abs), error: errCode(err) });
  }
  return out;
}

/** Every surface's files as ledger entries, keyed by surface. */
export function surfaceFiles(run) {
  const roots = surfaceRoots(run);
  const files = Object.fromEntries(SNAPSHOT.map((key) => [key, roots[key].flatMap((r) => walk(run, r.abs, []))]));
  files.instructions = [...instructionSnapshot(run.dirs.work)].map(([rel, bytes]) => ({ path: `work/${rel}`, sha256: sha256(bytes), size: bytes.length }));
  return files;
}

function ledgerLine(ctx, run, step, when, fields) {
  const line = {
    schema: 'z0-ledger/1', runName: run.runName, sequence: run.s.id, arm: run.arm, seed: run.seed, position: step.position, order: step.order,
    taskId: step.t.id, when, at: new Date().toISOString(), verified: null, restorable: null, copyErrors: [], ...fields,
  };
  appendLine(ctx, ctx.ledgerFile, `${JSON.stringify(line)}\n`);
  return line;
}

let cpSync = fs.cpSync;

/** Test seam in place of mocking node:fs (the lint bans module mocks); null puts the real copy back. */
export function __setSurfaceCopy(fn) {
  cpSync = fn ?? fs.cpSync;
}

function copyRoot(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
}

/** Hash every surface into the ledger; at `pre-*` also copy each restorable surface aside. A failed copy marks the snapshot unrestorable, never the run. */
export function snapshotSurfaces(ctx, run, when, step) {
  const surfaces = surfaceFiles(run);
  if (!when.startsWith('pre-')) return { when, surfaces, line: ledgerLine(ctx, run, step, when, { surfaces }) };
  const copyDir = path.join(ctx.snapDir, run.runName, run.arm, `seed${run.seed}`, when);
  const roots = surfaceRoots(run);
  const copied = new Map();
  const copyErrors = [];
  const fail = (surface, err) => {
    copyErrors.push({ surface, code: errCode(err) });
    ctx.log(`${cellName(run, step.t)}: ${when} copy of ${surface} failed (${errCode(err)}); a retry cannot restore it`);
  };
  try {
    fs.rmSync(copyDir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    fail('*', err);
  }
  for (const key of copyErrors.length ? [] : SNAPSHOT) {
    try {
      const own = roots[key].filter((r) => !r.linked);
      for (const r of own) if (lexists(r.abs)) copyRoot(r.abs, path.join(copyDir, key, r.name));
      copied.set(key, own);
    } catch (err) {
      fail(key, err);
    }
  }
  const restorable = copyErrors.length === 0;
  return { when, surfaces, copyDir, copied, restorable, line: ledgerLine(ctx, run, step, when, { restorable, copyErrors, surfaces }) };
}

export function snapFromLine(ctx, run, line) {
  const copyDir = path.join(ctx.snapDir, run.runName, run.arm, `seed${run.seed}`, line.when);
  const roots = surfaceRoots(run);
  const saved = path.join(copyDir, 'autoMemory');
  const named = new Set([...roots.autoMemory.filter((r) => !r.linked).map((r) => r.name), ...(fs.existsSync(saved) ? fs.readdirSync(saved) : [])]);
  roots.autoMemory = [...named].sort().map((name) => ({ name, abs: path.join(run.dirs.claudeConfig, 'projects', name, 'memory') }));
  return { when: line.when, surfaces: line.surfaces, copyDir, restorable: line.restorable === true, copied: new Map(SNAPSHOT.map((key) => [key, roots[key].filter((r) => !r.linked)])) };
}

const rootOf = (run, key, name) => {
  const { claudeConfig, codexHome, hippoHome, work } = run.dirs;
  if (key === 'autoMemory') return path.join(claudeConfig, 'projects', name, 'memory');
  if (key === 'userInstructions') return path.join(claudeConfig, name);
  if (key === 'hippoGlobal') return hippoHome;
  if (key === 'hippoWork') return path.join(work, '.hippo');
  return path.join(codexHome, name);
};

const FIXED_ROOTS = {
  userInstructions: ['CLAUDE.md', 'rules'], codexMemories: ['memories'], codexInstructions: ['AGENTS.md', 'AGENTS.override.md'], hippoGlobal: ['hippo-home'], hippoWork: ['.hippo'],
};

export function copyMatchesLine(copyDir, line, run) {
  const listed = (key) => {
    const out = [];
    const walkCopy = (abs, as) => {
      const st = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!st) return;
      if (st.isDirectory()) for (const name of fs.readdirSync(abs)) walkCopy(path.join(abs, name), path.join(as, name));
      else if (st.isSymbolicLink()) out.push(`${relOf(run, as)}\tlink\t${sha256(fs.readlinkSync(abs))}\t${st.size}`);
      else out.push(`${relOf(run, as)}\tfile\t${sha256(fs.readFileSync(abs))}\t${st.size}`);
    };
    const dir = path.join(copyDir, key);
    const fixed = FIXED_ROOTS[key];
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (fixed && !fixed.includes(name)) out.push(`${name}\tmisnamed`);
      else walkCopy(path.join(dir, name), rootOf(run, key, name));
    }
    return out.sort();
  };
  return SNAPSHOT.every((key) => {
    const want = (line.surfaces[key] ?? []);
    if (want.some((e) => e.error)) return false;
    return JSON.stringify(listed(key)) === JSON.stringify(want.map((e) => `${e.path}\t${e.link ? 'link' : 'file'}\t${e.sha256}\t${e.size}`).sort());
  });
}

const IMPORTED = 'agent-memory:';
/** A row hippo imported from a coding agent's own notes (src/agent-memories/tools.ts). */
export const isImported = (e) => String(e.source ?? '').startsWith(IMPORTED);
// The tool stays in an imported row's prefix (agent-memory:claude-code); other sources keep their first part.
const prefixOf = (e) => String(e.source ?? '').split(':').slice(0, isImported(e) ? 2 : 1).join(':');
export const collapse = (s) => s.replace(/\s+/g, ' ').trim();
// One context-render.ts contextLine bullet, as scripts/z1-replay.mjs parses it.
const BULLET = /^- \*\*\[[^\]]+\](?: ⚠️)? (?:Previously observed \(\d{4}-\d{2}-\d{2}\): |Consider checking: )?(?:\[global\] )?([\s\S]*)\*\*(?: \[[^\]]*\])?(?: \(\d+%\))?$/;

/** Store entries whose content a bullet printed; a `[truncated]` bullet matches by prefix (z1-replay.mjs). */
function bulletEntries(byContent, bullet) {
  const m = BULLET.exec(bullet);
  if (!m) return [];
  const text = collapse(m[1]);
  if (byContent.has(text) || !text.endsWith(' [truncated]')) return byContent.get(text) ?? [];
  const head = text.slice(0, -' [truncated]'.length);
  return [...byContent].filter(([k]) => k.startsWith(head)).flatMap(([, es]) => es);
}

/** The bullet a part opens with: the longest blank-line-bounded prefix that parses, since a memory may hold blank lines itself. */
function wholeBullet(part) {
  const cuts = [...part.matchAll(/\n\n/g)].map((m) => m.index).reverse();
  for (const end of [part.length, ...cuts]) {
    const head = part.slice(0, end).trim();
    if (BULLET.test(head)) return head;
  }
  return part.split('\n\n')[0].trim();
}

/** Hippo rows in hook-added texts, matched by content to `entries` (each with `global`); every repeat counts, as it is paid again (prereg 93). */
export function injectedRows(texts, entries) {
  const byContent = new Map();
  for (const e of entries) byContent.set(collapse(e.content), [...(byContent.get(collapse(e.content)) ?? []), e]);
  const counts = { rows: 0, importedRows: 0, chars: 0, importedChars: 0, unmatched: 0, ambiguous: 0 };
  const rows = [];
  for (const part of texts.flatMap((t) => t.split(/\n(?=- \*\*\[)/))) {
    if (!part.startsWith('- **[')) continue;
    const bullet = wholeBullet(part);
    counts.rows++;
    counts.chars += bullet.length;
    const hits = bulletEntries(byContent, bullet);
    const imported = hits.filter(isImported).length;
    if (!hits.length) counts.unmatched++;
    else if (imported && imported < hits.length) counts.ambiguous++;
    else rows.push({ prefix: prefixOf(hits[0]), global: Boolean(hits[0].global), chars: bullet.length });
    if (hits.length && imported === hits.length) {
      counts.importedRows++;
      counts.importedChars += bullet.length;
    }
  }
  return { counts, rows };
}

/** The injected rows' counts for the record, with each matched row's source prefix written to the ledger. */
export function recordInjected(ctx, run, step, texts, entries) {
  const { counts, rows } = injectedRows(texts, entries);
  ledgerLine(ctx, run, step, 'injected', { rows });
  return counts;
}

const sameFiles = (a = [], b = []) => JSON.stringify(a) === JSON.stringify(b);

/** Put every surface that copied back as the snapshot holds it, then re-hash; true only if the snapshot was whole and every hash matches. */
export function restoreSurfaces(ctx, run, snap, when, step) {
  let ok = snap.restorable;
  const now = surfaceRoots(run);
  // A folder linked now leads outside the run, so nothing is deleted or written through it; the hash check then fails.
  const through = new Set(now.autoMemory.filter((r) => r.linked).map((r) => r.abs));
  for (const [key, all] of snap.copied) {
    const roots = all.filter((r) => !through.has(r.abs));
    // The cut-off attempt can start a memory dir for a project folder, or a Codex state file, the snapshot never saw.
    const extra = key === 'autoMemory' || key === 'codexState' ? now[key].filter((r) => !r.linked && !roots.some((s) => s.abs === r.abs)) : [];
    try {
      for (const r of [...roots, ...extra]) fs.rmSync(r.abs, { recursive: true, force: true, maxRetries: 3 });
      for (const r of roots) {
        const from = path.join(snap.copyDir, key, r.name);
        if (lexists(from)) copyRoot(from, r.abs);
      }
    } catch (err) {
      ok = false;
      ctx.log(`${cellName(run, step.t)}: ${when} of ${key} failed (${errCode(err)})`);
    }
  }
  // Only what this restore put back is compared; restoreInstructions restores and owns `instructions`.
  const after = surfaceFiles(run);
  const keys = [...snap.copied.keys()];
  const verified = keys.every((k) => sameFiles(after[k], snap.surfaces[k]));
  ledgerLine(ctx, run, step, when, { verified, surfaces: Object.fromEntries(keys.map((k) => [k, after[k]])) });
  return ok && verified;
}
