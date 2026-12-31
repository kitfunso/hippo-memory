// `hippo quarantine unscreened`: prints the Slack and GitHub texts that no arrival screen marked.
import { unscreenedPages, type UnscreenedText } from '../../api/auth/unscreened.js';
import { localDay } from '../../base/util/token-text.js';
import { cliApiContext } from './api-context.js';
import { fail } from './exit.js';
import { boolFlag, type CommandContext } from './flag-values.js';
import { resolveAuthRoot } from './shared.js';

function printText(row: UnscreenedText): void {
  const by = row.author ? ` by ${row.author}` : '';
  console.log(`--- ${row.id} [${row.source}] ${localDay(row.created)}${by}`);
  if (row.replaced) console.log('    replaced: recall no longer gives it');
  console.log(
    `    ${row.preview ?? `This text is from a private channel or repository. Read it: hippo inspect ${row.id}`}`,
  );
  console.log(`    ${row.scope ?? 'no scope'}, ${row.artifactRef}\n`);
}

/** What a reader of the list must know. `hippo forget` takes no --global, so a global list leaves it out. */
function notesOf(count: number, tenantId: string, global: boolean): string[] {
  const company = `This list is for the company "${tenantId}" only. HIPPO_TENANT names another company.`;
  if (count === 0) {
    return [
      'Each text from Slack or GitHub was screened when it came in, or there is none.',
      company,
    ];
  }
  const found =
    count === 1
      ? '1 text from Slack or GitHub carries no sign that hippo screened it when it came in.'
      : `${count} texts from Slack or GitHub carry no sign that hippo screened them when they came in.`;
  const reject = `hippo reject <id> --reason "<why>"${global ? ' --global' : ''}`;
  const notes = [
    found,
    company,
    'hippo 1.50 to 2.x left no sign on a text that passed the screen, so these can include such texts.',
    `Refuse one from now on, and delete it with each memory of the same text that is not personal: ${reject}`,
  ];
  const forget = 'hippo forget <id> --archive --reason "<why>"';
  return global
    ? notes
    : [...notes, `Delete one for good; its metadata and your reason stay: ${forget}`];
}

/** `hippo quarantine unscreened [--json] [--global]` */
export async function handleUnscreened({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  if (flags['server'] !== undefined) {
    fail('hippo quarantine unscreened reads a store on this machine. Run it on the server.');
  }
  const global = boolFlag(flags, 'global');
  const json = boolFlag(flags, 'json');
  const ctx = cliApiContext(resolveAuthRoot(hippoRoot, flags), tenantId);
  const kept: UnscreenedText[] = [];
  let count = 0;
  for await (const page of unscreenedPages(ctx)) {
    count += page.length;
    if (json) kept.push(...page);
    else page.forEach(printText);
  }
  const notes = notesOf(count, tenantId, global);
  if (json) console.log(JSON.stringify({ unscreened: kept, notes }, null, 2));
  else console.log(notes.join('\n'));
}
