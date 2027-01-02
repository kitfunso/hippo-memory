// hippo changes port 443 of Tailscale only when nothing but its own target is there.
import { expect, it } from 'vitest';
import { closeFunnel, funnelOf, type Programs } from '../../src/surface/cli/way-in.js';

const OURS = 'http://127.0.0.1:6791';
const other = { '/other': { Proxy: 'http://127.0.0.1:80' } };

it.each([
  { on443: 'our Funnel', handlers: { '/': { Proxy: OURS } }, kind: 'ours', done: true, changes: true },
  { on443: 'their own page on our old port', handlers: { '/': { Proxy: OURS } }, isOurs: false, kind: 'busy' },
  { on443: 'our target, not public', handlers: { '/': { Proxy: OURS } }, isPublic: false, kind: 'free', done: true },
  { on443: 'our target and another path', handlers: { '/': { Proxy: OURS }, ...other }, kind: 'shared', done: false },
  { on443: 'another program', handlers: { '/': { Proxy: 'http://127.0.0.1:80' } }, kind: 'busy', done: true },
  { on443: 'files, not a program', handlers: { '/': { Path: '/srv' } }, kind: 'busy', done: true },
])('with $on443 it is $kind', ({ handlers, isPublic = true, isOurs = true, kind, done = true, changes = false }) => {
  const calls: string[] = [];
  const programs: Programs = {
    platform: 'linux',
    tailscale: () => '/opt/tailscale',
    run: (_, args) => {
      if (args[0] === 'status') return '{"BackendState":"Running","Self":{"DNSName":"pc.ts.test."}}';
      if (args[0] === 'funnel') calls.push(args.join(' '));
      const at = 'pc.ts.test:443';
      return JSON.stringify({
        TCP: { 443: {} },
        Web: { [at]: { Handlers: handlers } },
        AllowFunnel: { [at]: isPublic },
      });
    },
  };
  const file = { port: 6791, ...(isOurs && { funnel: true as const }) };
  expect(funnelOf(programs, file).kind).toBe(kind);
  expect(closeFunnel(programs, file)).toBe(done);
  expect(calls).toEqual(changes ? ['funnel --https=443 off'] : []);
});
