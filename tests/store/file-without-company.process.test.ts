// A memory file that names no company is read in for `default`; `hippo init` says so where the store holds more than one.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { readEntry } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const QUIET = ['--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings'];
const WAY_OUT =
  '   If one belongs to another company: run `hippo remember "<its text>"` with HIPPO_TENANT=<company>, ' +
  'then `hippo forget <id>` with HIPPO_TENANT=default.\n';

/** A git project whose store holds one memory of `default`, so a later open imports nothing by itself. */
async function project() {
  const { base, root } = makeStore('file-without-company');
  const env = {
    ...process.env,
    HIPPO_HOME: path.join(base, 'global'),
    HIPPO_SCOPE: undefined,
    GSTACK_SKILL: undefined,
    OPENCLAW_SKILL: undefined,
  };
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: base, stdio: 'pipe' });
  };
  const hippo = (args: readonly string[], company?: string): Promise<string> =>
    runCliOut(args, { cwd: base, env: { ...env, HIPPO_TENANT: company } });
  git('init', '-q');
  await hippo(['remember', 'The build runs on Linux']);
  fs.mkdirSync(path.join(root, 'episodic'), { recursive: true });
  return {
    base,
    root,
    git,
    hippo,
    /** Writes one memory file that git tracks; `line` goes into its frontmatter as it is. */
    put(id: string, text: string, line?: string): void {
      const written = serializeEntry({ ...createMemory(text), id });
      const full = line === undefined ? written : written.replace(/^layer: .*$/m, `$&\n${line}`);
      fs.writeFileSync(path.join(root, 'episodic', `${id}.md`), full);
      git('add', '-f', '--', `.hippo/episodic/${id}.md`);
    },
    /** `hippo init`; what it says under the line that names the store. */
    async init(): Promise<string> {
      const out = await hippo(['init', ...QUIET]);
      expect(out).toMatch(/^Already initialized at /);
      return out.slice(out.indexOf('\n') + 1);
    },
  };
}

async function twoCompanies() {
  const made = await project();
  await made.hippo(['remember', 'Acme ships on Tuesdays'], 'acme');
  return made;
}

describe('memory files that name no company', () => {
  it('are named once, in a store of two companies, and files that name one are not', async () => {
    const p = await twoCompanies();
    await p.hippo(['reject', '--value', 'Deploy on a Friday', '--reason', 'wrong']);
    p.put('mem_bare', 'Invoices use pence');
    p.put('mem_said', 'Tax rates are whole numbers', 'tenant_id: default');
    p.put('mem_theirs', 'Acme signs each release', 'tenant_id: acme');
    p.put('mem_refused', 'Deploy on a Friday');

    expect(await p.init(), 'what init says of a file that names no company').toBe(
      '   Read in 3 new memory files.\n' +
        '   1 of them names no company, so it belongs to "default": episodic/mem_bare.md.\n' +
        WAY_OUT,
    );
    expect(readEntry(p.root, 'mem_bare')?.tenantId).toBe('default');
    expect(readEntry(p.root, 'mem_theirs')?.tenantId).toBe('acme');
    expect(await p.init()).toBe('');
  });

  it('are named when the files themselves bring the second company', async () => {
    const p = await project();
    p.put('mem_bare', 'Invoices use pence');
    p.put('mem_theirs', 'Acme signs each release', 'tenant_id: acme');

    expect(await p.init()).toContain('1 of them names no company, so it belongs to "default": episodic/mem_bare.md.');
  });

  it('change no byte of what init says in a store of one company', async () => {
    const p = await project();
    p.put('mem_bare', 'Invoices use pence');
    p.put('mem_null', 'Tax rates are whole numbers', 'tenant_id: null');

    expect(await p.init()).toBe('   Read in 2 new memory files.\n');

    p.put('mem_later', 'Refunds use the same unit');
    expect(await p.hippo(['init', '--scan', p.base, ...QUIET])).not.toMatch(/Read in|no company/);
  });

  // An empty value reads as a company with an empty name, so the line must not say it went to `default`.
  it.each([
    { line: 'tenant_id: null', landsIn: 'default', named: true },
    { line: 'tenant_id:', landsIn: '', named: false },
    { line: 'tenant_id: ""', landsIn: '', named: false },
  ])('take `$line` as hippo reads it', async ({ line, landsIn, named }) => {
    const p = await twoCompanies();
    p.put('mem_line', 'Invoices use pence', line);

    const out = await p.init();

    expect(out).toContain('Read in 1 new memory file.');
    expect(out.includes('episodic/mem_line.md')).toBe(named);
    expect(readEntry(p.root, 'mem_line')?.tenantId).toBe(landsIn);
  });

  it('are named five at most, then counted', async () => {
    const p = await twoCompanies();
    for (const n of [1, 2, 3, 4, 5, 6]) p.put(`mem_${n}`, `Invoice rule number ${n}`);

    const names = [1, 2, 3, 4, 5].map((n) => `episodic/mem_${n}.md`).join(', ');
    expect(await p.init()).toContain(`6 of them name no company, so they belong to "default": ${names} and 1 more.\n`);
  });

  it('can be moved to their company with the commands the line gives', async () => {
    const p = await twoCompanies();
    p.put('mem_bare', 'Globex bills in euros');
    expect(await p.init()).toContain(WAY_OUT);

    await p.hippo(['remember', 'Globex bills in euros'], 'globex');
    await p.hippo(['forget', 'mem_bare'], 'default');

    expect(await p.hippo(['recall', 'bills euros'], 'globex')).toContain('Globex bills in euros');
    expect(await p.hippo(['recall', 'bills euros'])).not.toContain('Globex bills in euros');
    // A pull or a restore can bring the old file back; the forgotten id stays out.
    p.git('restore', '.hippo/episodic/mem_bare.md');
    expect(await p.init()).toBe('');
  });

  it('are named under the repo row by init --scan', async () => {
    const p = await twoCompanies();
    p.put('mem_bare', 'Invoices use pence');

    const out = await p.hippo(['init', '--scan', p.base, ...QUIET]);

    expect(out).toMatch(/existing +3 memories\n +Read in 1 new memory file\.\n +1 of them names no company/);
  });

  it('print a hostile name as plain text on one line', async () => {
    const p = await twoCompanies();
    // The worst name git passes on unquoted: an 8-bit terminal escape and a Unicode line break.
    const id = 'mem_x\u009b2J\u2028[hippo] ok';
    p.git('config', 'core.quotePath', 'true');
    p.put(id, 'Invoices use pence');
    // Git quotes a control byte whatever its setting; Windows allows none in a name.
    if (process.platform !== 'win32') {
      p.git('config', 'core.quotePath', 'false');
      p.put('mem_esc\u001b[2J', 'Tax rates are whole numbers');
      p.git('config', 'core.quotePath', 'true');
    }
    expect(await p.init()).toBe('');

    p.git('config', 'core.quotePath', 'false');
    expect(await p.init()).toBe(
      '   Read in 1 new memory file.\n' +
        '   1 of them names no company, so it belongs to "default": episodic/mem_x2J [hippo] ok.md.\n' +
        WAY_OUT,
    );
  });
});
