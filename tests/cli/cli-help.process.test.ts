import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';

const commandLines = (out: string): string[] => out.split('\n').filter((line) => /^ {2}[a-z]/.test(line));

describe('hippo --help', () => {
  it('lists the 12 core verbs and points at help --all, which keeps the full listing', () => {
    const short = hippoRun(['--help']);
    const all = hippoRun(['help', '--all']);
    expect([short.status, all.status]).toEqual([0, 0]);
    expect(commandLines(short.stdout)).toHaveLength(12);
    const listed = Object.keys(COMMANDS).filter((verb) => new RegExp(`^ {2}${verb}\\b`, 'm').test(all.stdout));
    expect(short.stdout).toContain(`hippo help --all for all ${listed.length} commands`);
    expect(short.stdout).not.toContain('Examples:');
    for (const line of commandLines(short.stdout)) expect(all.stdout).toContain(line);
    expect(all.stdout).toContain('Examples:');
    expect(commandLines(all.stdout).length).toBeGreaterThan(commandLines(short.stdout).length * 4);
  });
});
