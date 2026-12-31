import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { verbUsage } from '../../src/cli.js';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';

const commandLines = (out: string): string[] => out.split('\n').filter((line) => /^ {2}[a-z]/.test(line));

describe('hippo --help', () => {
  it('lists the 13 core verbs and points at help --all, which keeps the full listing', () => {
    const short = hippoRun(['--help']);
    const all = hippoRun(['help', '--all']);
    expect([short.status, all.status]).toEqual([0, 0]);
    expect(commandLines(short.stdout)).toHaveLength(13);
    const listed = Object.keys(COMMANDS).filter((verb) => new RegExp(`^ {2}${verb}\\b`, 'm').test(all.stdout));
    expect(short.stdout).toContain(`hippo help --all for all ${listed.length} commands`);
    expect(short.stdout).not.toContain('Examples:');
    for (const line of commandLines(short.stdout)) expect(all.stdout).toContain(line);
    expect(all.stdout).toContain('Examples:');
    expect(commandLines(all.stdout).length).toBeGreaterThan(commandLines(short.stdout).length * 4);
  });

  it.each([
    [
      ['help', 'recall'],
      ['recall', '--help'],
    ],
    [
      ['help', 'audit', 'prune'],
      ['audit', 'prune', '--help'],
    ],
  ])('hippo %j prints the help of that command', (asked, flag) => {
    const answer = hippoRun(asked);
    expect([answer.status, answer.stdout]).toEqual([0, hippoRun(flag).stdout]);
  });

  it.each(['remember', 'recall', 'context', 'forget'] as const)('%s names every flag it reads', (verb) => {
    const text = verbUsage(verb) ?? '';
    const flags = Object.values(COMMANDS[verb].flags).flat();
    const lines = (name: string) => text.match(new RegExp(`^ +--${name}(?![\\w-])`, 'gm'))?.length;
    expect(flags.filter((name) => lines(name) !== 1)).toEqual([]);
  });

  it.each(['recall', 'context'] as const)('%s says that --scope ranks, as memories of other scopes stay', (verb) => {
    expect(verbUsage(verb)).toMatch(/--scope <s> +Rank this scope higher/);
  });
});

describe('hippo forget --help', () => {
  it('says that a backup keeps the text of a forgotten memory', () => {
    expect(hippoRun(['forget', '--help']).stdout).toMatch(/\.hippo\/backups\/ keep its text until you delete them/);
  });
});

describe('help says how far a command reaches', () => {
  it.each([
    ['sleep', 'Covers every tenant in the store, merging and deduping each by itself.'],
    ['dedup', 'Covers every tenant in the store; the same text in two tenants stays in both.'],
  ])('hippo %s', (verb, said) => {
    expect(hippoRun([verb, '--help']).stdout.replace(/\s+/g, ' ')).toContain(said);
  });
});

describe('bin/hippo.js', () => {
  it('names the oldest Node that package.json allows, before any import an old Node lacks', () => {
    const root = join(import.meta.dirname, '..', '..');
    const engines = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines.node;
    const bin = readFileSync(join(root, 'bin', 'hippo.js'), 'utf8');
    const [, major, minor, text] = /major < (\d+) .* minor < (\d+)[\s\S]*?needs Node ([\d.]+) or later/.exec(bin) ?? [];
    expect([`>=${major}.${minor}.0`, `>=${text}.0`]).toEqual([engines, engines]);
    expect(bin).not.toMatch(/import \{[^}]*\} from 'node:module'/);
  });
});
