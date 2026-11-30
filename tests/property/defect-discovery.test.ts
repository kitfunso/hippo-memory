import { describe, expect, it } from 'vitest';
import { bulletsUnder } from '../../scripts/defects/discover.mjs';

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
