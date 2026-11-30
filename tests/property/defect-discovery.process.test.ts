import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FROZEN_COMMIT,
  ISSUE_SNAPSHOT,
  bulletsUnder,
  discover,
  formatCounts,
  type DiscoverCounts,
} from '../../scripts/defects/discover.mjs';

const ROOT = join(import.meta.dirname, '..', '..');

const folders: string[] = [];

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LOG = [
  '# Changelog',
  '',
  '## 3.2.0 - 2026-11-01',
  '',
  '- a bullet straight under the version',
  '',
  '### Added',
  '- not a fix',
  '',
  '### Fixed',
  '- **one.** text',
  '  - a nested bullet counts too',
  '* a star bullet',
  '',
  '### Security',
  '- **two.** text',
  '',
  '#### Fixed (P1 from senior review)',
  '- **three.** text',
  '',
  '### Fixes',
  '- not named Fixed',
  '',
  '## 3.1.0 - 2026-10-01',
  '- under the version again',
].join('\n');

describe('the bullets the frozen search counts', () => {
  it('counts every bullet, nested ones too, under a heading that starts with Fixed', () => {
    expect(bulletsUnder(LOG, ['Fixed'])).toBe(4);
  });

  it('counts the Security headings on their own', () => {
    expect(bulletsUnder(LOG, ['Security'])).toBe(1);
  });

  it('ends a section at the next heading of any level, so a version heading holds none', () => {
    expect(bulletsUnder(LOG, ['Added'])).toBe(1);
    expect(bulletsUnder(LOG, ['Fixed', 'Security'])).toBe(5);
  });

  it('is zero for a text with no such heading', () => {
    expect(bulletsUnder('- a\n- b\n', ['Fixed'])).toBe(0);
    expect(bulletsUnder('', ['Fixed'])).toBe(0);
  });
});

const COUNTS: DiscoverCounts = {
  commit: FROZEN_COMMIT,
  fixed: 674,
  security: 153,
  fragments: 1,
  commits: 645,
  issues: 14,
  liveIssues: null,
};

describe('the frozen issue count', () => {
  // SAFETY: the file is checked in with exactly these two fields.
  const snapshot = JSON.parse(readFileSync(join(ROOT, ISSUE_SNAPSHOT), 'utf8')) as { commit: string; ids: number[] };

  it('is a checked-in list of issue numbers at the frozen commit, so it does not move with the live tracker', () => {
    expect(snapshot.commit).toBe(FROZEN_COMMIT);
    expect(snapshot.ids.length).toBe(COUNTS.issues);
    expect(new Set(snapshot.ids).size).toBe(snapshot.ids.length);
    expect(snapshot.ids.every((id) => Number.isInteger(id) && id > 0)).toBe(true);
  });

  it('prints a live count on its own labelled line, and no such line without it', () => {
    expect(formatCounts(COUNTS)).not.toContain('live');
    const lines = formatCounts({ ...COUNTS, liveIssues: 21 }).split(/\r?\n/);
    expect(lines.at(-1)).toMatch(/^\s*21 {2}live GitHub issues now \(not frozen\)$/);
    expect(lines.filter((line) => line.includes('GitHub issues'))).toHaveLength(2);
  });
});

describe('the issue count of a commit', () => {
  it('follows the commit, not how its id is spelled, and is skipped for any other commit', () => {
    const root = mkdtempSync(join(tmpdir(), 'discover-fixture-'));
    folders.push(root);
    const git = (...args: string[]): string => {
      const settings = [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'commit.gpgsign=false',
      ];
      return spawnSync('git', ['-C', root, ...settings, ...args], { encoding: 'utf8' }).stdout.trim();
    };
    git('init', '--quiet');
    writeFileSync(join(root, 'CHANGELOG.md'), '## 1.0.0\n\n### Fixed\n\n- one\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'first');
    const full = git('rev-parse', 'HEAD');
    mkdirSync(join(root, 'scripts', 'defects'), { recursive: true });
    const snapshot = { commit: full.slice(0, 9).toUpperCase(), ids: [3, 4, 5] };
    writeFileSync(join(root, ISSUE_SNAPSHOT), JSON.stringify(snapshot));

    for (const spelling of [full, full.toUpperCase(), full.slice(0, 9), 'HEAD']) {
      expect(discover(root, { commit: spelling }).issues, spelling).toBe(3);
    }

    writeFileSync(join(root, 'CHANGELOG.md'), '## 1.0.1\n\n### Fixed\n\n- two\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'second');
    expect(discover(root, { commit: 'HEAD' }).issues).toBeNull();
    expect(discover(root, { commit: full }).issues).toBe(3);
  });
});
