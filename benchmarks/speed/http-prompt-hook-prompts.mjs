import { promptSearchTerms } from '../../dist/base/rank/prompt-recall.js';

const FIRST = 'how do I run the tests for the http server before I push';
const ASKS = ['how do I', 'what breaks when we', 'why does it fail to', 'where should we', 'who owns the step to'];
const VERBS = ['run', 'deploy', 'release', 'migrate', 'rollback', 'review', 'profile', 'index', 'backup', 'rotate'];
const THINGS = [
  'tests',
  'schema',
  'ledger',
  'worker',
  'server',
  'cache',
  'website',
  'benchmark',
  'pricing',
  'install',
  'hooks',
  'sleep',
  'vectors',
  'tenant',
  'audit',
  'dashboard',
  'grant',
  'paper',
  'extension',
  'windows',
];
const WHENS = ['before push', 'after merge', 'on windows', 'in ci', 'for the release', 'under load'];

function distinctPrompts(count) {
  const seen = new Set([promptSearchTerms(FIRST).sort().join(' ')]);
  const prompts = [];
  for (let i = 0; prompts.length < count && i < count * 50; i++) {
    const ask = ASKS[i % ASKS.length];
    const verb = VERBS[Math.floor(i / ASKS.length) % VERBS.length];
    const thing = THINGS[(i * 7) % THINGS.length];
    const other = THINGS[(i * 3 + 5) % THINGS.length];
    const prompt = `${ask} ${verb} the ${thing} and ${other} ${WHENS[i % WHENS.length]}`;
    const terms = promptSearchTerms(prompt).sort().join(' ');
    if (seen.has(terms)) continue;
    seen.add(terms);
    prompts.push(prompt);
  }
  if (prompts.length < count) throw new Error(`only ${prompts.length} distinct prompts for ${count} turns`);
  return prompts;
}

export function benchPrompts(steady) {
  const fresh = Math.max(10, Math.floor(steady / 3));
  const turns = distinctPrompts(steady * 2 + fresh);
  return {
    first: FIRST,
    steady: turns.slice(0, steady),
    recallOff: turns.slice(steady, steady * 2),
    fresh: turns.slice(steady * 2),
  };
}
