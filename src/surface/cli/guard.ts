// `hippo guard`: adds, lists and removes guards, and switches their check after each turn on or off.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isClaudeMemoryNote } from '../../api/agent-memories.js';
import { OFF_AFTER_WRONG, type GuardEvent } from '../../base/guards/guard-log.js';
import type { TurnWork } from '../../base/guards/turn-work.js';
import { guardFiles, type GuardEntry } from '../../infra/guards/guard-files.js';
import { runGuards, whyGuardCannotRun, type GuardFault } from '../../infra/guards/guard-sandbox.js';
import { guardHookOn, resolveJsonHookPaths, setGuardHook } from '../hooks-install/json-hooks.js';
import { cliMachine } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { fail } from './exit.js';
import type { CommandContext } from './flag-values.js';
import { ADD_COMMAND } from './guard-text.js';
import { readStdinBounded } from './stdin.js';

const EMPTY_TURN: TurnWork = { files: [], commands: [], commits: [], reply: '' };

const NOT_RUNNING = {
  changed: 'the note changed since the guard was made; add the guard again',
  off: `the last ${OFF_AFTER_WRONG} answers said Not broken; add the guard again to restart it`,
  gone: 'the note is gone; hippo guard remove deletes the guard',
} as const;

async function faultOnEmptyTurn(code: string): Promise<GuardFault | 'alarm' | undefined> {
  const outcome = (await runGuards([{ id: 'new', code }], EMPTY_TURN)).get('new');
  if (outcome === undefined || 'fault' in outcome) return outcome?.fault ?? 'died';
  return outcome.messages.length > 0 ? 'alarm' : undefined;
}

async function addGuard(note: string): Promise<void> {
  if (!isClaudeMemoryNote(note, cliMachine())) {
    fail(
      `Not saved: ${note} is not a Claude Code memory note. Give the path of a note in a memory folder.`,
    );
  }
  if (!fs.existsSync(note)) {
    fail(`Not saved: there is no note at ${note}. Give the path of a note that exists.`);
  }
  const { text: code, timedOut } = await readStdinBounded();
  if (timedOut) {
    fail(
      'Not saved: the input did not end, so the code may be cut. Send the whole function again.',
    );
  }
  if (!code?.trim()) {
    fail(`Not saved: no code came in. Run ${ADD_COMMAND} "<note file>" < guard.js`);
  }
  const fault = whyGuardCannotRun(code) ?? (await faultOnEmptyTurn(code));
  if (fault === 'alarm') {
    fail('Not saved: the guard alarms on an empty turn. Make it return [] when nothing is wrong.');
  }
  if (fault !== undefined) {
    fail(`Not saved: the code has a fault (${fault}). Fix the function and add it again.`);
  }
  guardFiles(cliGlobalRoot()).save(note, code);
  console.log(`Saved the guard for ${note}.`);
}

function guardLines(guard: GuardEntry, events: readonly GuardEvent[]): string[] {
  if (guard.state === 'damaged') {
    return [
      `damaged  ${guard.file}`,
      '  does not run: hippo cannot read it; delete this file or add the guard again',
    ];
  }
  const { record, state, code } = guard;
  const own = events.filter((e) => e.guard === guard.id && e.at >= record.created);
  const count = (kind: GuardEvent['kind']): number => own.filter((e) => e.kind === kind).length;
  const blocked = state === 'live' ? whyGuardCannotRun(code) : undefined;
  const why =
    state === 'live'
      ? blocked && `the code holds ${blocked}(); add the guard again without it`
      : NOT_RUNNING[state];
  return [
    `${blocked ? 'blocked' : state}  ${record.note}`,
    ...(why ? [`  does not run: ${why}`] : []),
    `  questions: ${count('asked')}, answered "Not broken": ${count('wrong')}`,
  ];
}

function listGuards(): void {
  const files = guardFiles(cliGlobalRoot());
  const events = files.events();
  const guards = files.list(events);
  const lines = guards.flatMap((guard) => guardLines(guard, events));
  if (guards.length === 0) {
    lines.push(
      `No guards yet. To make one, save a function for a note: ${ADD_COMMAND} "<note file>" < guard.js`,
    );
  }
  lines.push(
    guardHookOn()
      ? 'Guards are on for this computer.'
      : 'Guards are off for this computer: hippo guard on',
  );
  console.log(lines.join('\n'));
}

function removeGuard(note: string): void {
  if (!guardFiles(cliGlobalRoot()).remove(note)) {
    fail(`No guard for ${note}. hippo guard list shows the note of each guard.`);
  }
  console.log(`Removed the guard for ${note}.`);
}

function switchGuards(on: boolean): void {
  const state = on ? 'on' : 'off';
  if (!setGuardHook(on)) {
    console.log(`Guards were ${state} already. Nothing changed.`);
    return;
  }
  console.log(
    `Guards are ${state}: hippo changed ${resolveJsonHookPaths('claude-code').settings}.`,
  );
}

/** Runs one `hippo guard` subcommand; a refusal exits with a message that says what to do next. */
export async function handleGuard({ args }: CommandContext): Promise<void> {
  const [sub, file] = args;
  if (sub === 'list') return listGuards();
  if (sub === 'on' || sub === 'off') return switchGuards(sub === 'on');
  if ((sub === 'add' || sub === 'remove') && file) {
    return sub === 'add' ? addGuard(path.resolve(file)) : removeGuard(path.resolve(file));
  }
  fail('Usage: hippo guard add "<note file>" | list | remove "<note file>" | on | off');
}
