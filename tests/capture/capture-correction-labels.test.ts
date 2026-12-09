// A reply labelled "No:" or "Yes, keep doing that:" pins as a user rule without its label, and a rule that says
// `X` is no longer retires the same project's older rules that use `X`. Real SQLite stores in tmp dirs, no mocks.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { runCapture } from '../../src/surface/capture/command.js';
import { extractFromTexts, isStatedRule } from '../../src/surface/capture/extract.js';
import type { SessionTurn } from '../../src/surface/capture/transcript.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const REQUEST = 'Add a retry with backoff to fetchJson in src/net.ts.';
const REASON = 'the maintainers require it';

describe('which labelled replies pin', () => {
  it.each([
    ['No: Use `pnpm`, because the lockfile is pnpm. Please fix it.', 'Use `pnpm`, because the lockfile is pnpm'],
    ['Yes, keep doing that: run `make lint` before you commit.', 'run `make lint` before you commit'],
    ['Yes keep doing that: keep each test file under `tests/unit`.', 'keep each test file under `tests/unit`'],
  ])('pins the labelled reply %s', (reply, rule) => {
    const items = extractFromTexts([REQUEST, reply], 2, 1);
    expect(items.filter(isStatedRule).map((item) => item.content)).toEqual([rule]);
  });

  it.each([
    ['agent text', [REQUEST, 'No: the build failed on `main`.'], 1],
    ['a short reply', [REQUEST, 'No: wrong file.'], 2],
    ['praise', [REQUEST, 'Yes, keep doing that: looks good.'], 2],
    ['a comma reply', [REQUEST, 'no, do the critique properly like the last one.'], 2],
    ['a comma reply with a limit', [REQUEST, 'no, not the round 4 run. we ran a benchmark at midnight.'], 2],
    ['a retry', [REQUEST, 'Nope, try again.'], 2],
  ])('does not pin %s', (_name, texts, userTexts) => {
    expect(extractFromTexts(texts, userTexts, 1).filter(isStatedRule)).toEqual([]);
  });
});

describe('a rule that says `X` is no longer', () => {
  const OLD_RULE = 'Run the tests with `npm test -- <file>`, not the bare `vitest`';
  const NEW_RULE = 'Run the tests with `npx vitest run <file>`; `npm test -- <file>` is no longer the test command';
  const KEEP_RULE = 'Run `npm test` before every push';
  const AGREE_RULE = 'Run the tests with `npx vitest run <file>`, not the bare `npm test -- <file>`';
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
  const liveRules = (project: string, tenantId = 'default'): string[] =>
    loadAllEntries(root, tenantId)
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
    await captureIn('proj-a', teach(AGREE_RULE));
    await captureIn('proj-b', teach(OLD_RULE));
    await captureIn('proj-a', teach(OLD_RULE), 'other');
    expect(liveRules('proj-a')).toContain(stored(OLD_RULE));
    await captureIn('proj-a', teach(NEW_RULE));
    expect(liveRules('proj-a')).toEqual([stored(AGREE_RULE), stored(KEEP_RULE), stored(NEW_RULE)].sort());
    expect(liveRules('proj-b')).toEqual([stored(OLD_RULE)]);
    expect(liveRules('proj-a', 'other')).toEqual([stored(OLD_RULE)]);
  });

  it('retires an old rule taught earlier in the same session', async () => {
    await captureIn('proj-a', [...teach(OLD_RULE), done, user(`No: ${NEW_RULE}, because ${REASON}. Please fix it.`)]);
    expect(liveRules('proj-a')).toEqual([stored(NEW_RULE)]);
  });
});
