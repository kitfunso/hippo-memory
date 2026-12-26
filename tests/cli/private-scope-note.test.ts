// `private:<x>` reads like a private scope and is not one, so the command says it and still saves.
import { describe, expect, it } from 'vitest';
import { makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

describe('hippo remember --scope', () => {
  it.each([
    ['private:legal', true],
    ['slack:private:C1', false],
    ['team:legal', false],
  ])('%s: note %s, and the note is saved', async (scope, noted) => {
    const { base, root } = makeStore('private-note');
    const r = await runCliAs(['remember', 'the legal review runs on Fridays', '--scope', scope], {
      cwd: base,
      env: { ...process.env, HIPPO_HOME: root },
    });
    expect(r.stdout).toContain('Remembered');
    const note = `Note: "${scope}" is not a private scope. A private channel is written "<source>:private:<name>".`;
    expect(r.stderr.includes(note)).toBe(noted);
  });
});
