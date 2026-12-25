// A reply labelled "No:" or "Yes, keep doing that:" pins as a user rule without its label, and a rule that says
// `X` is no longer retires the same project's older rules that use `X`. Real SQLite stores in tmp dirs, no mocks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deserializeEntry } from '../../src/base/memory/markdown.js';
import { runCapture } from '../../src/surface/capture/command.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { extractFromTexts, isStatedRule } from '../../src/surface/capture/extract.js';
import { withFollowUpRules } from '../../src/surface/capture/follow-up.js';
import { USER_RULE_TAG } from '../../src/base/memory/entry.js';
import { endsEveryUse, retiredSpans, ruleRetires, type RetireCandidate } from '../../src/base/memory/rule-replaces.js';
import type { SessionTurn } from '../../src/surface/capture/transcript.js';
import { captureTarget as cliCaptureTarget } from '../../src/surface/cli/hook-runtime.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const REQUEST = 'Add a retry with backoff to fetchJson in src/net.ts.';
const REASON = 'the maintainers require it';

describe('which labelled replies pin', () => {
  it.each([
    ['No: Use `pnpm`, because the lockfile is pnpm. Please fix it.', 'Use `pnpm`, because the lockfile is pnpm'],
    [
      'Yes, keep doing that: run `make lint` before you commit, because CI runs it.',
      'run `make lint` before you commit, because CI runs it',
    ],
    [
      'Yes keep doing that: keep each test file under `tests/unit`, because the runner globs it.',
      'keep each test file under `tests/unit`, because the runner globs it',
    ],
    [
      'No: Error wrapping: use `errors.Wrapf(err, msg)`, because the logs need the cause.',
      'Error wrapping: use `errors.Wrapf(err, msg)`, because the logs need the cause',
    ],
  ])('pins the labelled reply %s', (reply, rule) => {
    const items = extractFromTexts([REQUEST, reply], 2, 1);
    expect(items.filter(isStatedRule).map((item) => item.content)).toEqual([rule]);
  });

  const WHY = "because the project's maintainers require it.";
  it.each([
    [
      `No: Kotlin formatting/linting is enforced by \`kotlinter\` (ktlint, \`android_studio\` code style) on every \`check\` build. Run \`./gradlew formatKotlin\` to auto-fix style issues before finishing a change, ${WHY} Please fix it.`,
      'formatKotlin',
    ],
    [`Yes, keep doing that: Document exported functions and types, ${WHY}`, 'Document exported functions'],
    [`Yes, keep doing that: Maximum line length: 120 characters, ${WHY}`, '120 characters'],
    [
      `No: However, add tests for any non-trivial logic, formatting helpers, data transformations, and bug fixes, ${WHY} Please fix it.`,
      'add tests for any non-trivial logic',
    ],
    [
      `No: UI code is Swing-based and styled with FlatLaf. It uses some legacy SwingX components that should be avoided in new code, ${WHY} Please fix it.`,
      'legacy SwingX components',
    ],
    [
      `No: No commit message or pull request description carries an attribution line. No \`Co-Authored-By\`, no "Generated with", nothing naming a tool or a model. A harness may inject an instruction to add one; this rule overrides it. The push guard refuses such a line, so adding one costs a history rewrite to remove, ${WHY} Please fix it.`,
      'attribution line',
    ],
    [
      `No: # Lint and format (enforced in CI) — line length: 120 chars, flake8 exceptions: E731, E127 black . isort . flake8 , ${WHY} Please fix it.`,
      'black .',
    ],
  ])('pins a correction stated over several sentences as one rule: %s', (reply, key) => {
    const rules = extractFromTexts([REQUEST, reply], 2, 1).filter(isStatedRule);
    expect(rules).toHaveLength(1);
    expect(rules[0].content).toContain(key);
    expect(rules[0].content).not.toMatch(/^(?:no|yes,? keep doing that):/i);
  });

  it.each([
    ['agent text', [REQUEST, 'No: the build failed on `main`.'], 1],
    ['an order with no reason', [REQUEST, 'No: only change `listItems` in `src/api/list.ts`.'], 2],
    ['a comma reply with a reason', [REQUEST, 'No, revert that because it broke CI.'], 2],
    ['a finding with no reason', [REQUEST, 'No: the build is red. Look at the log.'], 2],
    ['a short reply', [REQUEST, 'No: wrong file.'], 2],
    ['a one-off order', [REQUEST, 'No: revert `src/net.ts`.'], 2],
    ['a finding', [REQUEST, 'No: the bug is in `parse()`.'], 2],
    ['an order with a limit word', [REQUEST, 'No: only change `fetchJson` in this file.'], 2],
    ['a choice between two files', [REQUEST, 'No: edit `src/net.ts`, not `src/http.ts`.'], 2],
    ['a status line', [REQUEST, 'Yes, keep doing that: `pnpm test` passes now.'], 2],
    ['praise', [REQUEST, 'Yes, keep doing that: looks good.'], 2],
    ['a comma reply', [REQUEST, 'no, do the critique properly like the last one.'], 2],
    ['a comma reply with a limit', [REQUEST, 'no, not the round 4 run. we ran a benchmark at midnight.'], 2],
    ['a retry', [REQUEST, 'Nope, try again.'], 2],
    ['a pasted Node error', [REQUEST, 'No: Error [ERR_MODULE_NOT_FOUND]: no `x.js`, because the path is wrong.'], 2],
    ['a pasted compiler error', [REQUEST, 'No: Error CS0246: no type `Foo` found, because a using is missing.'], 2],
  ])('does not pin %s', (_name, texts, userTexts) => {
    expect(extractFromTexts(texts, userTexts, 1).filter(isStatedRule)).toEqual([]);
  });
});

describe('a rule that says `X` is no longer', () => {
  const OLD_RULE = 'Run the tests with `npm test -- <file>`, not the bare `vitest`';
  const NEW_RULE = 'Run the tests with `npx vitest run <file>`; `npm test -- <file>` is no longer the test command';
  const GONE_RULE = 'From now on use `npx vitest run <file>`, `npm test -- <file>` is no longer used';
  const KEEP_RULE = 'Run `npm test` before every push';
  const FAULT_RULES = [
    '`npm test -- <file>` is no longer flaky after the retry fix',
    '`npm test -- <file>` is no longer a problem after the retry fix',
    '`npm test -- <file>` is no longer the problem after the retry fix',
    '`npm test -- <file>` is no longer the main bottleneck in CI',
  ];
  const AGREE_RULES = [
    'Run the tests with `npx vitest run <file>`, not the bare `npm test -- <file>`',
    'Use `npx vitest run <file>` instead of `npm test -- <file>`',
    'Use `npx vitest run <file>`; never use `npm test -- <file>`',
    'Use `npx vitest run <file>`; don’t use `npm test -- <file>`',
  ];
  const stored = (rule: string): string => `${rule}, because ${REASON}`;
  const done: SessionTurn = { role: 'assistant', text: 'Added the retry and its test.' };
  const user = (text: string): SessionTurn => ({ role: 'user', text });
  const teach = (rule: string): SessionTurn[] => [
    user(REQUEST),
    done,
    user(`No: ${rule}, because ${REASON}. Please fix it.`),
  ];

  let root: string;

  const captureIn = (project: string, turns: SessionTurn[], tenantId = 'default') =>
    runCapture(captureTarget(root), {
      tenantId,
      source: 'last-session',
      sessionTurns: turns,
      dryRun: false,
      global: false,
      originProject: { name: project, legacyName: project },
    });
  // The model picks the sentences `reply` names; the pattern reads every turn as usual.
  const captureWithPicks = (turns: SessionTurn[], reply: string, project = 'proj-a') => {
    const llm: Llm = { send: async () => ({ ok: true, text: reply }) };
    return runCapture(
      { ...captureTarget(root), llm },
      {
        tenantId: 'default',
        source: 'last-session',
        sessionTurns: turns,
        dryRun: false,
        global: false,
        originProject: { name: project, legacyName: project },
      },
    );
  };
  const liveRules = (project: string, tenantId = 'default'): string[] =>
    loadAllEntries(root, tenantId)
      .filter((e) => e.originProject === project && e.pinned && e.supersededBy === null)
      .map((e) => e.content)
      .sort();

  const mirroredRules = (project: string): string[] =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /mem_[^/\\]*\.md$/.test(file))
      .flatMap((file) => deserializeEntry(readFileSync(join(root, file), 'utf8'), new Date()) ?? [])
      .filter((e) => e.originProject === project && e.pinned && e.supersededBy === null)
      .map((e) => e.content)
      .sort();

  beforeEach(() => {
    const scratch = makeRoot('correction-labels', { init: false });
    root = join(scratch, 'project', '.hippo');
    initTestStore(root);
    const global = join(scratch, 'global');
    initTestStore(global);
    vi.stubEnv('HIPPO_HOME', global);
  });

  it('retires the old rule of the same project and tenant, and keeps the rest', async () => {
    await captureIn('proj-a', teach(OLD_RULE));
    await captureIn('proj-a', teach(KEEP_RULE));
    for (const rule of AGREE_RULES) await captureIn('proj-a', teach(rule));
    await captureIn('proj-b', teach(OLD_RULE));
    await captureIn('proj-a', teach(OLD_RULE), 'other');
    writeEntry(root, {
      ...createMemory(`Pinned by hand: ${OLD_RULE}`, { source: 'capture', confidence: 'observed', pinned: true }),
      originProject: 'proj-a',
    });
    expect(liveRules('proj-a')).toContain(stored(OLD_RULE));
    await captureIn('proj-a', teach(NEW_RULE));
    expect(liveRules('proj-a')).toEqual(
      [...AGREE_RULES.map(stored), stored(KEEP_RULE), stored(NEW_RULE), `Pinned by hand: ${OLD_RULE}`].sort(),
    );
    expect(liveRules('proj-b')).toEqual([stored(OLD_RULE)]);
    expect(liveRules('proj-a', 'other')).toEqual([stored(OLD_RULE)]);
  });

  it('retires nothing when the reversing rule is a duplicate and is not written', async () => {
    await captureIn('proj-a', teach(NEW_RULE));
    await captureIn('proj-a', teach(OLD_RULE));
    await captureIn('proj-a', teach(NEW_RULE));
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(OLD_RULE)].sort());
  });

  it.each(FAULT_RULES)('retires nothing when the rule says only that a fault is gone: %s', async (rule) => {
    await captureIn('proj-a', teach(OLD_RULE));
    await captureIn('proj-a', teach(rule));
    expect(liveRules('proj-a')).toEqual([stored(rule), stored(OLD_RULE)].sort());
  });

  it.each([
    'just run the tests, `npm run build` is no longer needed before them',
    'ask before you push, `main` is no longer the only branch that we deploy',
    '`CI=1` is no longer needed for the lint step',
    'lint with `eslint`; `ruff` is no longer the first step in the pre-commit hook',
    '`CI=1` is no longer required unless you publish',
    '`docs/` is no longer our last stop in a review',
    '`CI=1` is no longer needed for the app build',
  ])('retires nothing when the rule ends one use only: %s', (rule) => {
    expect(retiredSpans(rule)).toEqual([]);
  });

  it.each([
    '`yarn` is no longer needed',
    '`yarn` is no longer needed here',
    '`yarn` is no longer required, for the lockfile is gone',
    '`yarn` is no longer the way we do it',
    '`yarn` is no longer our test runner',
    '`yarn` is no longer our first choice, use `vitest`',
    '`yarn` is no longer needed in this repo, use `pnpm`',
    '`yarn` is no longer needed for this project',
    '`yarn` is no longer used for the tests',
  ])('names the text to retire: %s', (rule) => {
    expect(retiredSpans(rule)).toEqual(['yarn']);
  });

  it.each([
    ['`yarn` is no longer used', true],
    ['Rule: `yarn` is no longer needed any more; use `pnpm` instead.', true],
    ['Run `npx vitest`. `npm test` is no longer allowed', true],
    ['From now on use `prettier` for formatting, `eslint` is no longer used', false],
    ['Rule: on Windows `make` is no longer supported, use `just`', false],
    ['Rule: `zod` is no longer used, though the API still needs it', false],
    ['`yarn` is no longer used. The docs build still uses it.', false],
    ['`yarn` is no longer needed in this repo, use `pnpm`', false],
    ['`eslint` is no longer used for formatting, use `prettier`', false],
    ['`npm run build` is no longer allowed in the pre-commit hook', false],
    ['once `yarn` is no longer used, delete its lockfile', false],
    ['`yarn` is no longer used; `npm test` is no longer flaky', false],
  ])('reads "%s" as the plain end of every use: %s', (rule, ends) => {
    expect(endsEveryUse(rule)).toBe(ends);
  });

  it.each([
    ['Never push straight to `main`', true],
    ['Do not edit files in `main` by hand', true],
    ['Never merge without `main`', false],
    ['Never skip `main`', false],
    ['Never deploy by hand, use `main`', false],
  ])('a rule that says a role of `main` is gone leaves "%s" live: %s', async (rule, stays) => {
    const gone = 'Open pull requests against `develop`; `main` is no longer the default branch';
    await captureIn('proj-a', teach(rule));
    await captureIn('proj-a', teach(gone));
    expect(liveRules('proj-a')).toEqual([stored(gone), ...(stays ? [stored(rule)] : [])].sort());
  });

  it('retires an old rule taught earlier in the same session', async () => {
    await captureIn('proj-a', [...teach(OLD_RULE), done, user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`)]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('retires an old rule the model picks, though capture writes it after the reversal', async () => {
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${OLD_RULE}, because ${REASON}.`),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
      ],
      '[{"i": 0, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('retires an old rule the model picks from the turn that reverses it', async () => {
    await captureWithPicks(
      [user(REQUEST), done, user(`${OLD_RULE}, because ${REASON}. No: ${NEW_RULE}, because ${REASON}.`)],
      '[{"i": 0, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('retires an old rule when a later turn repeats an earlier note as a rule', async () => {
    const LOG = 'Write the logs to `logs/app.log`';
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${LOG}, because ${REASON}.`),
        ...teach(OLD_RULE).slice(1),
        done,
        user(`${NEW_RULE}, because ${REASON}.`),
        done,
        user(`No: ${LOG}, because ${REASON}. Please fix it.`),
      ],
      '[{"i": 2, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(LOG), stored(NEW_RULE)].sort());
  });

  it('keeps a rule said again after its reversal, though the model picked it first', async () => {
    const RULE = 'Run the tests with `npm test -- <file>`. Keep each run under a minute';
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${RULE}, because ${REASON}.`),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(`No: ${RULE}, because ${REASON}. Please fix it.`),
      ],
      '[{"i": 0, "s": [0, 1]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(RULE), stored(NEW_RULE)].sort());
  });

  it('keeps a one-sentence rule the model picked when the person says it again after its reversal', async () => {
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${OLD_RULE}, because ${REASON}.`),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(`No: ${OLD_RULE}, because ${REASON}. Please fix it.`),
      ],
      '[{"i": 0, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(OLD_RULE)].sort());
  });

  const LOG = 'Write the logs to `logs/app.log`';
  it('retires an old rule its reversal follows in one turn, though a quote repeats it', async () => {
    const quoted = `No: ${OLD_RULE}, because ${REASON}. ${NEW_RULE}, because ${REASON}.\n\n> ${OLD_RULE}, because ${REASON}.`;
    await captureWithPicks([user(REQUEST), done, user(quoted)], '[{"i": 0, "s": [1]}]');
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('retires an old rule its reversal follows in one turn, though a later message quotes it', async () => {
    const both = `No: ${OLD_RULE}, because ${REASON}. ${NEW_RULE}, because ${REASON}.`;
    const quote = user(`> ${OLD_RULE}, because ${REASON}.`);
    await captureWithPicks([user(REQUEST), done, user(both), done, quote], '[{"i": 0, "s": [1]}]');
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('retires a two-sentence model rule when only one of its sentences is said again', async () => {
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${OLD_RULE}, because ${REASON}. ${LOG}, because ${REASON}.`),
        ...teach(NEW_RULE).slice(1),
        done,
        user(`No: ${LOG}, because ${REASON}. Please fix it.`),
      ],
      '[{"i": 0, "s": [0, 1]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('retires a labelled rule when the model picks its reversal from the same turn with other sentences', async () => {
    const turn = `${LOG}, because ${REASON}. No: ${OLD_RULE}, because ${REASON}. ${NEW_RULE}, because ${REASON}.`;
    await captureWithPicks([user(REQUEST), done, user(turn)], '[{"i": 0, "s": [0, 2]}]');
    expect(liveRules('proj-a')).not.toContain(stored(OLD_RULE));
    expect(liveRules('proj-a')).toHaveLength(1);
  });

  it('ranks three reversals of one turn in the order they were said', async () => {
    const swap = (from: string, to: string): string =>
      `Run the tests with \`${to} test\`; \`${from} test\` is no longer the test command`;
    const [toPnpm, toYarn, toNpm] = [swap('yarn', 'pnpm'), swap('npm', 'yarn'), swap('pnpm', 'npm')];
    const turn = `No: ${stored(toPnpm)}. No: ${stored(toYarn)}. ${stored(toNpm)}.`;
    await captureWithPicks([user(REQUEST), done, user(turn)], '[{"i": 0, "s": [2]}]');
    const written = loadAllEntries(root, 'default').filter((e) => e.originProject === 'proj-a' && e.pinned);
    expect(written).toHaveLength(3);
    expect(liveRules('proj-a')).toEqual([stored(toNpm), stored(toYarn)].sort());
  });

  it('keeps a model rule said again after its reversal, though the model also picked a question', async () => {
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${OLD_RULE}, because ${REASON}. Is that clear?`),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(`No: ${OLD_RULE}, because ${REASON}. Please fix it.`),
      ],
      '[{"i": 0, "s": [0, 1]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(OLD_RULE)].sort());
  });

  it('retires a two-sentence model rule said again only in words the model does not pick', async () => {
    const twice = `${OLD_RULE}. Keep each run under a minute, because ${REASON}.`;
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(twice),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(twice),
      ],
      '[{"i": 0, "s": [0, 1]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('keeps a model rule naming a home folder when the person says it again after its reversal', async () => {
    const atHome = 'Run the tests with `npm test -- <file>` in /home/dev/web';
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${atHome}, because ${REASON}.`),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(`${atHome}, because ${REASON}.`),
      ],
      '[{"i": 0, "s": [0]}]',
    );
    const live = liveRules('proj-a');
    expect(live).toHaveLength(2);
    expect(live).toContain(stored(NEW_RULE));
  });

  it('retires a model rule the person later asks about as a question', async () => {
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${OLD_RULE}, because ${REASON}.`),
        done,
        user(`${NEW_RULE}, because ${REASON}.`),
        done,
        user(`${OLD_RULE}, because ${REASON}?`),
      ],
      '[{"i": 0, "s": [0]}, {"i": 1, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('keeps a model rule said again after its reversal past the text the model reads', async () => {
    const context = 'This is plain context for the log. '.repeat(40);
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${OLD_RULE}, because ${REASON}.`),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(`${context}No: ${OLD_RULE}, because ${REASON}. Please fix it.`),
      ],
      '[{"i": 0, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(OLD_RULE)].sort());
  });

  it('keeps a two-sentence labelled rule the person labels again after its reversal', async () => {
    const rule = `${OLD_RULE}. Keep each run short`;
    const reverse = user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`);
    await captureIn('proj-a', [...teach(rule), done, reverse, done, ...teach(rule).slice(2)]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(rule)].sort());
  });

  it('mirrors each rule a capture retires as retired, in its own batch or an earlier one', async () => {
    const reverse = user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`);
    await captureIn('proj-a', [...teach(OLD_RULE), done, reverse]);
    await captureIn('proj-b', teach(OLD_RULE));
    await captureIn('proj-b', [user(REQUEST), done, reverse]);
    // The retired rows' mirrors are rewritten once the capture's job is done.
    await new Promise((resolve) => setImmediate(resolve));
    expect(mirroredRules('proj-a')).toEqual([stored(NEW_RULE)]);
    expect(mirroredRules('proj-b')).toEqual([stored(NEW_RULE)]);
  });

  describe('and a shared copy of the retired rule in the global store', () => {
    let global: string;
    beforeEach(() => {
      global = process.env.HIPPO_HOME!;
    });
    const gone = [user(REQUEST), done, user(GONE_RULE)];
    // The target the hooks and `hippo capture` build.
    const cliCapture = (turns: SessionTurn[], target = cliCaptureTarget(root, 'full')) =>
      runCapture(target, {
        tenantId: 'default',
        source: 'last-session',
        sessionTurns: turns,
        dryRun: false,
        global: false,
        originProject: { name: 'proj-a', legacyName: 'proj-a' },
      });
    const copyOf = (rule: string, source: string): void => {
      const row = loadAllEntries(root, 'default').find((e) => e.content === stored(rule))!;
      writeEntry(global, { ...row, id: `sem_${source.split(':')[0]}`, source, supersededBy: null });
    };
    const copies = (): string[] => loadAllEntries(global, 'default').map((e) => e.id);

    it('goes with the rule, and only that one', async () => {
      const log = vi.spyOn(console, 'log');
      await cliCapture(teach(OLD_RULE));
      copyOf(OLD_RULE, 'shared:proj-a:2026-01-01T00:00:00.000Z');
      copyOf(OLD_RULE, 'promoted:proj-a');
      writeEntry(global, {
        ...createMemory(stored(OLD_RULE), { source: 'shared:proj-b:2026-01-01T00:00:00.000Z' }),
        id: 'sem_other',
        created: '2026-01-02T00:00:00.000Z',
      });
      await cliCapture(gone);
      expect(liveRules('proj-a')).toEqual([GONE_RULE]);
      expect(copies().sort()).toEqual(['sem_other', 'sem_promoted']);
      expect(log.mock.calls.flat()).toContain('  Also removed shared copy in the global store sem_shared (pinned)');
    });

    it('goes though the copy was made of an unpinned note in the same words', async () => {
      const note = createMemory(stored(OLD_RULE), { source: 'capture', confidence: 'observed' });
      writeEntry(root, { ...note, originProject: 'proj-a' });
      copyOf(OLD_RULE, 'shared:proj-a:2026-01-01T00:00:00.000Z');
      await cliCapture(teach(OLD_RULE));
      expect(copies()).toEqual(['sem_shared']);
      await cliCapture(gone);
      expect(copies()).toEqual([]);
    });

    it('stays when the rule ends one use only, though the rule of the project retires', async () => {
      const oneUse = 'Format with `prettier`; `npm test -- <file>` is no longer used for formatting';
      await cliCapture(teach(OLD_RULE));
      copyOf(OLD_RULE, 'shared:proj-a:2026-01-01T00:00:00.000Z');
      await cliCapture(teach(oneUse));
      expect(liveRules('proj-a')).toEqual([stored(oneUse)]);
      expect(copies()).toEqual(['sem_shared']);
    });

    it('stays when the reversal only repeats the words of the copy', async () => {
      const note = createMemory(GONE_RULE, { source: 'capture', confidence: 'observed' });
      writeEntry(root, { ...note, originProject: 'proj-a' });
      writeEntry(global, { ...note, id: 'sem_shared', source: 'shared:proj-a:2026-01-01T00:00:00.000Z' });
      await cliCapture(gone);
      expect(loadAllEntries(root, 'default').find((e) => e.id === note.id)?.supersededBy).toBeTruthy();
      expect(copies()).toEqual(['sem_shared']);
    });

    it.each([
      ['the global store cannot be read', undefined, 'a copy of its old text may still be in the global store'],
      ['the removal throws', () => Promise.reject(new Error('locked')), 'shared copies of a replaced rule: locked'],
    ])('leaves the capture saved and warns when %s', async (_name, dropRetiredCopies, warning) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      await cliCapture(teach(OLD_RULE));
      const db = openHippoDb(global);
      db.exec('ALTER TABLE memories RENAME TO moved_away');
      closeHippoDb(db);
      const target = cliCaptureTarget(root, 'full');
      await cliCapture(gone, dropRetiredCopies ? { ...target, dropRetiredCopies } : target);
      expect(liveRules('proj-a')).toEqual([GONE_RULE]);
      expect(process.exitCode).toBeUndefined();
      expect(stderr.mock.calls.flat().join('')).toContain(warning);
    });
  });

  it('keeps a labelled rule said again after its reversal beside a file reference', async () => {
    const reverse = user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`);
    const again = user(`No: ${OLD_RULE}, because ${REASON}. See src/foo.ts:25:9 for details.`);
    await captureIn('proj-a', [...teach(OLD_RULE), done, reverse, done, again]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(OLD_RULE)].sort());
  });

  it('keeps a labelled rule with an abbreviation the person says again after its reversal', async () => {
    const rule = `${OLD_RULE}, e.g. before a push`;
    const reverse = user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`);
    await captureIn('proj-a', [...teach(rule), done, reverse, done, ...teach(rule).slice(2)]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(rule)].sort());
  });

  it('keeps a model rule picked again after its reversal from a message that wraps it differently', async () => {
    const wrapped = `Run the tests with\n\`npm test -- <file>\`, not the bare \`vitest\`, because ${REASON}.`;
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(wrapped),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(`${OLD_RULE}, because ${REASON}.`),
      ],
      '[{"i": 0, "s": [0, 1]}, {"i": 2, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(OLD_RULE)].sort());
  });

  it('keeps a labelled rule that starts like a heading the person says again after its reversal', async () => {
    const rule = `# Build: ${OLD_RULE}`;
    const reverse = user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`);
    await captureIn('proj-a', [...teach(rule), done, reverse, done, ...teach(rule).slice(2)]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(rule)].sort());
  });

  it('retires a two-sentence model rule whose sentences come back only in different messages', async () => {
    const minute = `Keep each run under a minute, because ${REASON}.`;
    await captureWithPicks(
      [
        user(REQUEST),
        done,
        user(`${OLD_RULE}. ${minute}`),
        done,
        user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`),
        done,
        user(`${OLD_RULE}.`),
        done,
        user(minute),
      ],
      '[{"i": 0, "s": [0, 1]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });

  it('retires a labelled rule for one home folder when the person says it for another', async () => {
    const alice = `${OLD_RULE} in /home/alice/web`;
    const bob = `${OLD_RULE} in /home/bob/web`;
    const reverse = user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`);
    await captureIn('proj-a', [...teach(alice), done, reverse, done, ...teach(bob).slice(2)]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(bob)].sort());
  });

  it('keeps a rule with a second label the person says again after its reversal', async () => {
    const rule = `Rule: ${OLD_RULE}`;
    const reverse = user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`);
    await captureIn('proj-a', [...teach(rule), done, reverse, done, ...teach(rule).slice(2)]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(rule)].sort());
  });

  it('follows batch order for two opposite reversals in one message', async () => {
    const toPnpm = 'Run the tests with `pnpm test`; `npm test` is no longer the test command';
    const toNpm = 'Run the tests with `npm test`; `pnpm test` is no longer the test command';
    await captureWithPicks(
      [user(REQUEST), done, user(`${toPnpm}, because ${REASON}. No: ${toNpm}, because ${REASON}.`)],
      '[{"i": 0, "s": [0]}]',
    );
    expect(liveRules('proj-a')).toEqual([stored(toPnpm)]);
  });

  it('keeps a labelled rule the person says again after its reversal in one session', async () => {
    const again = user(`No: ${OLD_RULE}, because ${REASON}. Please fix it.`);
    await captureIn('proj-a', [...teach(OLD_RULE), done, user(`No: ${NEW_RULE}, because ${REASON}.`), done, again]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE), stored(OLD_RULE)].sort());
  });

  it.each([
    ['typed after the reversal', 3_600_000, [NEW_RULE, OLD_RULE]],
    ['copied from before the reversal, as a forked session does', -3_600_000, [NEW_RULE]],
  ])('a retired rule in a later transcript, %s', async (_name, offset, live) => {
    await captureIn('proj-a', teach(OLD_RULE));
    await captureIn('proj-a', teach(NEW_RULE));
    const at = new Date(Date.now() + offset).toISOString();
    await captureIn(
      'proj-a',
      teach(OLD_RULE).map((turn) => ({ ...turn, at })),
    );
    expect(liveRules('proj-a')).toEqual(live.map(stored).sort());
  });

  it('keeps the later of two reversals in the same session', async () => {
    const toPnpm = 'Run the tests with `pnpm test`; `npm test` is no longer the test command';
    const toNpm = 'Run the tests with `npm test`; `pnpm test` is no longer the test command';
    await captureIn('proj-a', [...teach(toPnpm), done, user(`No: ${toNpm}, because ${REASON}. Please fix it.`)]);
    expect(liveRules('proj-a')).toEqual([stored(toNpm)]);
  });

  it('leaves live the rules a turn-by-turn reading leaves, over 40 generated sessions', async () => {
    const random = seeded(7);
    for (let n = 0; n < 40; n++) {
      const { texts, picks, live } = generatedSession(random);
      const turns = texts.flatMap((text) => [done, user(text)]);
      await captureWithPicks([user(REQUEST), ...turns], JSON.stringify(picks), `gen-${n}`);
      expect(liveRules(`gen-${n}`), JSON.stringify({ texts, picks })).toEqual(live);
    }
  }, 30_000);
});

/** Numbers in [0, 1) from mulberry32, so every run reads the same sessions. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface GeneratedSession {
  readonly texts: string[];
  readonly picks: { i: number; s: number[] }[];
  readonly live: string[];
}

/** One follow-up turn: plain sentences, the one the model picks or -1, and maybe a labelled one. */
interface GeneratedTurn {
  readonly plain: string[];
  readonly chosen: number;
  readonly labelled: string | null;
}

/** Follow-up turns of plain sentences the model may pick, then maybe a long aside past what the
 * model reads, a labelled sentence and an earlier sentence asked back as a question; a turn holds
 * one reversal at most, since capture orders rules by turn alone. */
function generatedSession(random: () => number): GeneratedSession {
  const commands = ['`npm test`', '`pnpm test`', '`yarn test`'];
  const pick = (n: number): number => Math.floor(random() * n);
  const said: string[] = [];
  const aside = 'This is plain context for the log. '.repeat(40).trim();
  const asks: (string | null)[] = [];
  const turns: GeneratedTurn[] = Array.from({ length: 2 + pick(3) }, () => {
    let reversed = false;
    const sentence = (): string => {
      const from = pick(3);
      if (reversed || random() < 0.5) return `Run the tests with ${commands[from]}`;
      reversed = true;
      const to = commands[(from + 1 + pick(2)) % 3];
      return `Run the tests with ${to}; ${commands[from]} is no longer the test command`;
    };
    const plain = Array.from({ length: 1 + pick(2) }, sentence);
    const labelled = random() < 0.7 ? sentence() : null;
    asks.push(said.length > 0 && random() < 0.7 ? said[pick(said.length)] : null);
    said.push(...plain, ...(labelled ? [labelled] : []));
    return { plain, labelled, chosen: random() < 0.6 ? pick(plain.length) : -1 };
  });
  const texts = turns.map(({ plain, labelled }, i) =>
    [
      ...plain.map((rule) => `${rule}, because ${REASON}.`),
      ...(random() < 0.5 ? [aside] : []),
      ...(labelled ? [`No: ${labelled}, because ${REASON}.`] : []),
      ...(asks[i] ? [`${asks[i]}, because ${REASON}?`] : []),
    ].join(' '),
  );
  const picks = turns.flatMap(({ chosen }, i) => (chosen >= 0 ? [{ i, s: [chosen] }] : []));
  return { texts, picks, live: liveAfter(turns) };
}

/** The rules left live when the person's turns are read in order, each turn's plain rules before
 * its reversal, and each saying of a text capture pins, picked or not, retires the live rules it
 * reverses. */
function liveAfter(turns: readonly GeneratedTurn[]): string[] {
  const row = (content: string): RetireCandidate => ({
    id: content,
    content,
    pinned: true,
    tags: [USER_RULE_TAG],
    source: 'capture',
    originProject: 'p',
    supersededBy: null,
    confidence: 'observed',
    scope: null,
  });
  const labelledOf = ({ labelled }: GeneratedTurn): string[] => (labelled ? [labelled] : []);
  const pinned = new Set(
    turns.flatMap((turn) => [...(turn.chosen >= 0 ? [turn.plain[turn.chosen]] : []), ...labelledOf(turn)]),
  );
  const reversesLast = (rule: string): number => (rule.includes('no longer') ? 1 : 0);
  const said = turns.flatMap((turn) =>
    [...turn.plain, ...labelledOf(turn)].sort((a, b) => reversesLast(a) - reversesLast(b)),
  );
  let live: string[] = [];
  for (const rule of said) {
    if (!pinned.has(rule)) continue;
    const content = `${rule}, because ${REASON}`;
    for (const span of retiredSpans(content)) {
      live = live.filter((held) => held === content || !ruleRetires(row(held), ['p'], span));
    }
    if (!live.includes(content)) live.push(content);
  }
  return live.sort();
}

describe('the order capture prints and counts', () => {
  it("keeps the model's rules after the pattern items, though a rule was said first", () => {
    const decision = { content: "Let's use `zod` for the config", category: 'decision', tags: [], turnsFromEnd: 0 };
    const rule = {
      content: 'Run `npm test` before every push',
      category: 'rule',
      tags: ['follow-up'],
      fromUser: true,
      sentences: [],
      turnsFromEnd: 1,
    };
    expect(withFollowUpRules([decision], [rule], (text) => text)).toEqual([decision, rule]);
  });
});
