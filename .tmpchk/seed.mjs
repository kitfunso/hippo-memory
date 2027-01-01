// node seed.mjs <built checkout> <installed hippo> <world> <notes per store>: a project store and a global store of made-up notes
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [, , copy, installed, worldArg, nArg] = process.argv;
const world = resolve(worldArg), N = Number(nArg);
const home = join(world, 'home'), proj = join(world, 'alder');
mkdirSync(home, { recursive: true }); mkdirSync(proj, { recursive: true });
Object.assign(process.env, { HOME: home, USERPROFILE: home, HIPPO_HOME: join(home, '.hippo'), HIPPO_SKIP_SCHEDULE: '1', HIPPO_SKIP_AUTO_INTEGRATIONS: '1' });
const git = (...a) => execFileSync('git', ['-C', proj, '-c', 'user.name=Alder', '-c', 'user.email=a@example.com', ...a]);
git('init', '-q'); writeFileSync(join(proj, 'CLAUDE.md'), '# Alder\n'); git('add', '.'); git('commit', '-qm', 'chore: start');
const bin = join(installed, 'bin/hippo.js');
execFileSync('node', [bin, 'init'], { cwd: proj, stdio: 'ignore' });
execFileSync('node', [bin, 'init', '--global'], { cwd: proj, stdio: 'ignore' });
const from = (f) => import(pathToFileURL(resolve(copy, f)).href);
const { writeEntry } = await from('dist/entry/testing.js');
const { createMemory } = await from('dist/index.js');
let s = 7 + N; const r = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); const pick = (a) => a[Math.floor(r() * a.length)];
const who = ['Alder', 'Birch', 'Cedar'];
const what = 'invoice parser,login page,search index,nightly export,billing worker,photo upload,map tiles,mail queue,rate limiter,audit trail,price feed,mobile build,sync daemon,report builder,cache layer,webhook relay,schema migration,token refresh,job scheduler,release script'.split(',');
const verb = 'fails when,must run before,was moved because,should never touch,needs a retry when,is slow if,drops rows when,locks up while'.split(',');
const why = 'the disk is full,two workers start together,the clock jumps back,a customer has no address,the token has expired,the list is empty,the network drops,the schema is old,the page is opened twice,the region is not set,the lock is held,the name has an accent'.split(',');
const now = Date.now();
for (const [root, mine] of [[join(proj, '.hippo'), true], [join(home, '.hippo'), false]]) {
  for (let i = 0; i < N; i++) {
    const a = pick(what);
    const text = `${pick(who)}: the ${a} ${pick(verb)} ${pick(why)}; look at worker ${Math.floor(r() * 9000 + 100)} (${a.split(' ')[0]}-${i}).`;
    const at = new Date(now - Math.floor(r() * 60 * 86400e3) - 2 * 86400e3);
    writeEntry(root, createMemory(text, { tags: ['note', ...(mine ? ['path:alder'] : [])], pinned: i % Math.ceil(N / 8) === 3, source: 'cli' }, at));
  }
}
console.log('seeded', N, 'notes in each store');
