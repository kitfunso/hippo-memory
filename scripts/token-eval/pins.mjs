// The hippo build and tool versions every Z0 record names, and the --pins check that keeps chunked calibration runs on one build.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { REPO, git } from './exec.mjs';
import { ARM_TABLE, claudeModelOf, isRound4Design } from './arms.mjs';
import { claudeVersionToken } from '../z7-sidechain-lib.mjs';

/** sha256 over every file under dir: relative path, size and bytes, in path order. */
export function treeHash(dir) {
  const h = createHash('sha256');
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();
  for (const f of files) {
    const bytes = fs.readFileSync(path.join(dir, f));
    h.update(`${f}\0${bytes.length}\0`).update(bytes);
  }
  return h.digest('hex');
}

/** The hippo that A2, A5 and X2 run: the runner checkout's commit, whether its tree differs from that commit, and its dist/ hash. */
export function hippoBuild(repo = REPO) {
  return {
    hippoCommit: git(['rev-parse', 'HEAD'], repo).trim(),
    hippoDirty: git(['status', '--porcelain'], repo).trim() !== '',
    hippoDistHash: treeHash(path.join(repo, 'dist')),
  };
}

const distFiles = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort();

export function distDifferences(oldDist, newDist) {
  const missing = [oldDist, newDist].filter((d) => !fs.statSync(d, { throwIfNoEntry: false })?.isDirectory());
  if (missing.length) return missing.map((d) => `${d} is not a folder`);
  const [before, after] = [distFiles(oldDist), distFiles(newDist)];
  const [inBefore, inAfter] = [new Set(before), new Set(after)];
  return [
    ...before.filter((f) => !inAfter.has(f)).map((f) => `${f} is missing from the new build`),
    ...after.filter((f) => !inBefore.has(f)).map((f) => `${f} is only in the new build`),
    ...before.filter((f) => inAfter.has(f) && !fs.readFileSync(path.join(oldDist, f)).equals(fs.readFileSync(path.join(newDist, f)))).map((f) => `${f} differs`),
  ];
}

export function resumeBuild({ pins, resumeOf, repo = REPO }) {
  const diff = distDifferences(path.join(resumeOf, 'dist'), path.join(repo, 'dist'));
  if (diff.length) throw new Error(`the resume checkout's hippo build is not the stopped run's: ${diff.length} difference(s), first ${diff.slice(0, 3).join('; ')}`);
  const bin = distDifferences(path.join(resumeOf, 'bin'), path.join(repo, 'bin'));
  if (bin.length) throw new Error(`the resume checkout's bin folder is not the stopped run's: first ${bin[0]}`);
  const now = hippoBuild(repo);
  if (now.hippoDirty) throw new Error(`${repo} has changes beyond its commit, so its commit does not name the resume entry`);
  const tag = spawnSync('git', ['describe', '--exact-match', '--tags', '--match', 'z0-r4-freeze-*', 'HEAD'], { cwd: repo, encoding: 'utf8' });
  if (tag.status !== 0) throw new Error('the resume checkout\'s commit carries no z0-r4-freeze tag, so it is not a reviewed freeze');
  if (pins.hippoDistHash !== now.hippoDistHash) throw new Error('the pins file pins another hippo dist hash than the resume checkout builds');
  if (!/^[0-9a-f]{40}$/.test(String(pins.hippoCommit))) throw new Error('the pins file names no hippo commit');
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', pins.hippoCommit, 'HEAD'], { cwd: repo, encoding: 'utf8' });
  if (ancestor.status !== 0) throw new Error(`the pinned hippo commit ${pins.hippoCommit} is not an ancestor of the resume checkout's commit`);
  return { scored: { hippoCommit: pins.hippoCommit, hippoDirty: false, hippoDistHash: now.hippoDistHash }, resumeCommit: now.hippoCommit };
}

/** The pins a run's start differs from, one line each; a key in `actual` that the pins file lacks counts as a difference. */
export function pinMismatches(pins, actual) {
  const bad = [];
  for (const [key, value] of Object.entries(actual)) {
    if (pins[key] === undefined) bad.push(`${key} is not pinned`);
    else if (String(pins[key]) !== String(value)) bad.push(`${key} is pinned ${pins[key]}, this run has ${value}`);
  }
  return bad;
}

/** What --pins compares before any session spends usage; Claude Code's version is its leading token, so "2.1.288 (Claude Code)" pins as 2.1.288.
 * Round 4 pins the effort and one model key per model the run's arms use (the arm table names them), not the --model flag. */
export function claudePinned(ctx) {
  const { hippoCommit, hippoDistHash } = ctx.hippoBuild;
  const claudeVersion = claudeVersionToken(ctx.claudeVersion);
  if (!isRound4Design(ctx.design)) return { claudeVersion, model: ctx.model, hippoCommit, hippoDistHash };
  const models = Object.fromEntries(ctx.arms.map((arm) => [ARM_TABLE[arm].pinKey, claudeModelOf(ctx.design, arm, ctx.model)]));
  return { claudeVersion, effort: ctx.effort, hippoCommit, hippoDistHash, ...models };
}

/** Checked once the Codex version is known and before its login vault opens. */
export const codexPinned = (tools) => ({ codexVersion: tools.codexVersion, codexModel: tools.codexModel });

/** Throws when a pins file is given and the run differs from it, or the hippo checkout differs from its commit. */
export function refuseOffPins(pins, actual, ctx) {
  if (!pins) return;
  const bad = pinMismatches(pins, actual);
  if (ctx.hippoBuild.hippoDirty) bad.push('the hippo checkout has changes beyond its commit, so the commit does not name the build');
  if (bad.length) throw new Error(`this run differs from --pins: ${bad.join('; ')}`);
}
