// `hippo guard`: adds, lists and removes guards, and switches their check after each turn on or off.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isClaudeMemoryNote } from '../../api/agent-memories.js';
import { guardCounts, type GuardEvent } from '../../base/guards/guard-log.js';
import type { CheckState } from './checks-live.js';
import type { TurnWork } from '../../base/guards/turn-work.js';
import {
  guardFiles,
  needsCheck,
  type GuardEntry,
  type GuardFiles,
} from '../../infra/guards/guard-files.js';
import { runGuards, whyGuardCannotRun, type GuardFault } from '../../infra/guards/guard-sandbox.js';
import {
  guardHookOn,
  guardSettings,
  noteHookOn,
  resolveJsonHookPaths,
} from '../hooks-install/json-hooks.js';
import { cliMachine } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { fail } from './exit.js';
import type { CommandContext } from './flag-values.js';
import { ADD_COMMAND } from './guard-text.js';
import { readStdinBounded } from './stdin.js';

// Loaded here, so that `hippo guard list` starts no slower.
const guardHook = () => import('./guard-hook.js');

const EMPTY_TURN: TurnWork = { user: '', files: [], commands: [], commits: [], reply: '' };
const ADD_EXAMPLE =
  `${ADD_COMMAND} "<note file>" < guard.js` +
  ` (PowerShell: Get-Content -Raw guard.js | ${ADD_COMMAND} "<note file>")`;

// A turn with each shape a file can have, so a guard that reads a null text fails here and not later.
const SAMPLE_TURN: TurnWork = {
  user: 'tidy the sample files',
  files: [
    {
      path: 'src/new.py',
      status: 'A',
      added: ['a = 1'],
      removed: [],
      before: null,
      after: 'a = 1\n',
    },
    {
      path: 'src/old.py',
      status: 'M',
      added: ['a = 2'],
      removed: ['a = 1'],
      before: 'a = 1\n',
      after: 'a = 2\n',
    },
    {
      path: 'src/gone.py',
      status: 'D',
      added: [],
      removed: ['a = 1'],
      before: 'a = 1\n',
      after: null,
    },
    {
      path: 'data/large.txt',
      status: 'M',
      added: ['b'],
      removed: ['a'],
      before: null,
      after: null,
    },
  ],
  commands: ['git status'],
  commits: ['update the sample files'],
  reply: 'Done.',
};

const IMPORT_REFUSAL =
  '`import` followed by (, . or / is not allowed, also in a string, a regex or a comment. ' +
  "Split the word ('imp' + 'ort(') or write [i]mport in a regex.";

const NOT_RUNNING = {
  changed: 'the note changed since the guard was made; add the guard again',
  off: 'its last answer said Not broken; add the guard again to restart it',
  gone: 'the note is gone; hippo guard remove deletes the guard',
} as const;

async function tryOn(code: string, work: TurnWork): Promise<GuardFault | 'alarm' | undefined> {
  const outcome = (await runGuards([{ id: 'new', code }], () => work)).get('new');
  if (outcome === undefined || 'fault' in outcome) return outcome?.fault ?? 'died';
  return outcome.messages.length > 0 ? 'alarm' : undefined;
}

/** Exits with the reason when the code cannot run, faults, or alarms on an empty turn. */
async function refuseBadCode(code: string): Promise<void> {
  if (whyGuardCannotRun(code) === 'import') fail(`Not saved: ${IMPORT_REFUSAL}`);
  const empty = await tryOn(code, EMPTY_TURN);
  if (empty === 'alarm') {
    fail('Not saved: the guard alarms on an empty turn. Make it return [] when nothing is wrong.');
  }
  if (empty !== undefined) {
    fail(`Not saved: the code has a fault (${empty}). Fix the function and add it again.`);
  }
  // An alarm on real work is what a guard is for; only a fault refuses it here.
  const sample = await tryOn(code, SAMPLE_TURN);
  if (sample !== undefined && sample !== 'alarm') {
    fail(
      `Not saved: the code has a fault (${sample}) on new, changed and deleted files. ` +
        'Check that `before` and `after` can be null, then add it again.',
    );
  }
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
    fail(`Not saved: no code came in. Run ${ADD_EXAMPLE}`);
  }
  await refuseBadCode(code);
  guardFiles(cliGlobalRoot()).save(note, code);
  await (await guardHook()).syncGuardHook();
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
  const { asked, wrong } = guardCounts(events, guard.id, record.created);
  const blocked = state === 'live' ? whyGuardCannotRun(code) : undefined;
  const why =
    state === 'live' ? blocked && `${IMPORT_REFUSAL} Add the guard again.` : NOT_RUNNING[state];
  return [
    `${blocked ? 'blocked' : state}  ${record.note}`,
    ...(why ? [`  does not run: ${why}`] : []),
    `  questions: ${asked}, answered "Not broken": ${wrong}`,
  ];
}

const NO_RUNNING = 'Guards are on; no guard runs now.';
const OFF_BEFORE_ANY =
  'Guards are off. Nothing changed now, and no rule check starts until hippo guard on.';
const hasLiveOrChangedGuard = (guards: readonly GuardEntry[]) =>
  guards.some((g) => g.state === 'live' || g.state === 'changed');

function checkLines({ n, rule, state, answered, stopped, asked, wrong }: CheckState): string[] {
  const why = stopped ? 'you stopped it' : 'its last answer said Not broken';
  return [
    `${state}  rule ${n}: ${rule}`,
    ...(stopped || answered ? [`  does not ask: ${why}`] : []),
    `  questions: ${asked}, answered "Not broken": ${wrong}`,
  ];
}

/** The last line of the list: what runs, and the command that changes it. */
function switchLine(
  files: GuardFiles,
  guards: readonly GuardEntry[],
  checks: readonly CheckState[],
): string {
  if (files.stopped()) return 'Guards are off for this computer: hippo guard on';
  if (checks.some((c) => c.state === 'live') && !guardHookOn()) {
    return 'The rule checks run once Claude Code has hippo hooks: hippo hook install claude-code';
  }
  if (!files.enabled()) {
    return checks.length === 0
      ? 'Guards are off for this computer: hippo guard on'
      : 'Code guards are off for this computer: hippo guard on turns them on too.';
  }
  if (needsCheck(guards) && !guardHookOn()) {
    return 'Guards are on, but the check is not in the settings file: hippo guard on';
  }
  return hasLiveOrChangedGuard(guards) ? 'Guards are on for this computer.' : NO_RUNNING;
}

async function listGuards(): Promise<void> {
  const { checkStates } = await import('./checks-live.js');
  const files = guardFiles(cliGlobalRoot());
  const events = files.events();
  const guards = files.list(events);
  const checks = checkStates(cliGlobalRoot(), events);
  const lines = guards.flatMap((guard) => guardLines(guard, events));
  if (guards.length === 0 && checks.length === 0) {
    lines.push(`No guards yet. To make one, save a function for a note: ${ADD_EXAMPLE}`);
  }
  lines.push(...checks.flatMap(checkLines), switchLine(files, guards, checks));
  console.log(lines.join('\n'));
  warnMissingNoteHook();
}

function warnMissingNoteHook(): void {
  if (!noteHookOn()) {
    console.log('Requests for new guards need the note hook: hippo hook install claude-code');
  }
}

async function removeGuard(note: string): Promise<void> {
  const removed = guardFiles(cliGlobalRoot()).remove(note);
  await (await guardHook()).syncGuardHook();
  if (!removed) {
    fail(`No guard for ${note}. hippo guard list shows the note of each guard.`);
  }
  console.log(`Removed the guard for ${note}.`);
}

/** Turns both kinds on or off: code guards run only after `on`, and `off` also stops rule checks. */
async function switchGuards(on: boolean): Promise<void> {
  const { syncGuardHook, newChecksLine, liveCheckIds } = await guardHook();
  const files = guardFiles(cliGlobalRoot());
  const ran = files.enabled() || liveCheckIds().size > 0;
  const was = on ? files.enabled() && !files.stopped() : !files.enabled() && files.stopped();
  files.setStopped(!on);
  files.setEnabled(on);
  const state = on ? 'on' : 'off';
  const { guards, checks, changed, added } = await syncGuardHook({ mayRemove: !on });
  const idle = on && checks.length === 0;
  if (idle && guards.length === 0) {
    console.log('Guards are on. hippo starts its check with the first guard.');
  } else if (idle && !hasLiveOrChangedGuard(guards)) console.log(NO_RUNNING);
  else if (changed) {
    console.log(
      `Guards are ${state}: hippo changed ${resolveJsonHookPaths('claude-code').settings}.`,
    );
  } else if (was) console.log(`Guards were ${state} already. Nothing changed.`);
  else if (!on && !ran) console.log(OFF_BEFORE_ANY);
  else console.log(`Guards are ${state}.`);
  if (added) console.log(newChecksLine(checks));
  if (on) warnMissingNoteHook();
}

/** Stops the check of line `n` of the rule page and no other. */
async function stopCheck(n: number): Promise<void> {
  const { checkStates } = await import('./checks-live.js');
  const files = guardFiles(cliGlobalRoot());
  const check = checkStates(cliGlobalRoot(), files.events()).find((state) => state.n === n);
  if (check === undefined) {
    fail(`Nothing was changed: rule ${n} has no check. hippo guard list shows the numbers.`);
  }
  const at = new Date().toISOString();
  files.append({ at, guard: check.id, session: '', turn: '', kind: 'off' });
  await (await guardHook()).syncGuardHook();
  console.log(`hippo no longer checks rule ${n}: ${check.rule}`);
}

/** Runs one `hippo guard` subcommand; a refusal exits with a message that says what to do next. */
export async function handleGuard({ args }: CommandContext): Promise<void> {
  const [sub, file] = args;
  const takesNote = sub === 'add' || sub === 'remove';
  const stopsOne = sub === 'off' && file !== undefined && /^\d+$/.test(file);
  const spare = args.slice(takesNote || stopsOne ? 2 : 1);
  if (spare.length > 0 && (takesNote || sub === 'list' || sub === 'on' || sub === 'off')) {
    fail(`hippo guard ${sub} got too many words, so nothing was changed: ${spare.join(', ')}`);
  }
  if (sub === 'list') return listGuards();
  // An npx-only install cannot run the hook later. Leave even the mark untouched.
  if (sub === 'on') {
    const { skipsUnderNpx } = await import('./install-steps.js');
    if (skipsUnderNpx('no guard hook was added')) return;
  }
  if (sub === 'on' || sub === 'off' || (takesNote && file)) guardSettings();
  if (stopsOne) return stopCheck(Number(file));
  if (sub === 'on' || sub === 'off') return switchGuards(sub === 'on');
  if (takesNote && file) {
    return sub === 'add' ? addGuard(path.resolve(file)) : removeGuard(path.resolve(file));
  }
  fail('Usage: hippo guard add "<note file>" | list | remove "<note file>" | on | off | off <n>');
}
