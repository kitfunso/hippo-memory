import { describe, expect, it } from 'vitest';
import { disabledRules } from '../../scripts/checks/lint-directives-plugin.mjs';

describe('disabledRules reads a disable comment the way oxlint 1.90 does', () => {
  it.each([
    [' oxlint-disable-next-line no-debugger', ['no-debugger']],
    [' oxlint-disable-next-line no-debugger, no-console -- why', ['no-debugger', 'no-console']],
    [' oxlint-disable-next-line no-console,no-debugger', ['no-console', 'no-debugger']],
    [' oxlint-disable-next-line no-console no-debugger', ['no-console', 'no-debugger']],
    [' oxlint-disable-next-line no-console\t no-debugger', ['no-console', 'no-debugger']],
    [' oxlint-disable-next-line no-debugger\n   no-console ', ['no-debugger', 'no-console']],
    [' oxlint-disable-next-line no-debugger - single dash reason', ['no-debugger']],
    [' oxlint-disable-next-line no-alert no-debugger - why', ['no-alert', 'no-debugger']],
    [' oxlint-disable-next-line no-console - no-debugger', ['no-console']],
    [' oxlint-disable-next-line no-console -- no-debugger', ['no-console']],
    [' oxlint-disable-next-line no-console-- no-debugger', ['no-console']],
    [' oxlint-disable-next-line no-console --no-debugger', ['no-console']],
    [' oxlint-disable-next-line no-console -no-debugger', ['no-console', '-no-debugger']],
    [' eslint-disable-line no-control-regex - control bytes are expected here', ['no-control-regex']],
    [' eslint-disable-line', ['all']],
    [' oxlint-disable -- every rule, with a reason', ['all']],
  ])('%j disables %j', (text, names) => {
    expect(disabledRules(text)).toEqual(names);
  });

  it.each([' oxlint-disabled no-debugger', ' a plain comment', ' see eslint-disable-line docs'])(
    '%j is not a directive',
    (text) => {
      expect(disabledRules(text)).toBeUndefined();
    },
  );
});
