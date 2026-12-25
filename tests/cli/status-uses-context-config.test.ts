// The status parts print from the config and embedder on the context they are given, not from a
// fresh read of the folder.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleInspect, handleStatus, physicsEnergyText } from '../../src/surface/cli/status.js';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import type { HippoConfig } from '../../src/base/config/config.js';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import type { PhysicsParticle } from '../../src/base/rank/physics.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntriesTogether } from '../_helpers/root-forms.js';

afterEach(() => vi.restoreAllMocks());

describe('status', () => {
  it('takes the embedder and its enabled flag from the context', async () => {
    const root = makeRoot('status-ctx-embed');
    const base = cliApiContext(root, 'default');
    const asked: HippoConfig['embeddings'][] = [];
    const provider = {
      kind: 'local',
      model: 'stub',
      id: 'stub',
      isAvailable: () => true,
      embed: async () => [],
    } satisfies EmbeddingProvider;
    const ctx = {
      ...base,
      config: { ...base.config, embeddings: { ...base.config.embeddings, enabled: false } },
      infra: {
        ...base.infra,
        embedderFor: (cfg: HippoConfig['embeddings']) => {
          asked.push(cfg);
          return provider;
        },
      },
    };
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await handleStatus({ hippoRoot: root, tenantId: 'default', args: [], flags: {} }, ctx);
    const lines = out.mock.calls.map((c) => String(c[0]));
    expect(asked).toEqual([ctx.config.embeddings]);
    expect(lines.some((l) => l.includes('disabled in config'))).toBe(true);
  });

  it('counts the pins that the prompt hook has no room for', async () => {
    const rule = (n: number) =>
      `Rule ${n}: never deploy service ${n} on a Friday without a reviewer and a rollback plan`;
    const linesFor = async (pins: number) => {
      const root = makeRoot(`status-pins-${pins}`);
      const entries = Array.from({ length: pins }, (_, n) => ({ ...createMemory(rule(n)), pinned: true }));
      writeEntriesTogether(root, entries);
      const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await handleStatus({ hippoRoot: root, tenantId: 'default', args: [], flags: {} });
      return out.mock.calls.splice(0).map((c) => String(c[0]));
    };
    expect((await linesFor(60)).find((l) => l.includes('Not in prompts'))).toMatch(/ [1-3]\d \(over/);
    expect((await linesFor(2)).some((l) => l.includes('Not in prompts'))).toBe(false);
  });

  it('prints all of it when the home store cannot open', async () => {
    const home = makeRoot('status-bad-home', { init: false });
    mkdirSync(join(home, 'hippo.db'));
    vi.stubEnv('HIPPO_HOME', home);
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const root = makeRoot('status-good-project');
    await handleStatus({ hippoRoot: root, tenantId: 'default', args: [], flags: {} });
    const lines = out.mock.calls.map((c) => String(c[0]));
    expect(lines).toContainEqual(expect.stringMatching(/Not in prompts: {2}not counted \(.+\)/));
    expect(lines).toContainEqual(expect.stringContaining('Last sleep:'));
  });

  it('prints physics energy with the gravity the context carries', async () => {
    const root = makeRoot('status-ctx-physics');
    const entries = [createMemory('particle a'), createMemory('particle b')];
    writeEntriesTogether(root, entries);
    const saved: PhysicsParticle[] = entries.map((e, i) => ({
      memoryId: e.id,
      position: [1, 0],
      velocity: [i * 0.5, 0.25],
      mass: 1,
      charge: 0,
      temperature: 1,
      lastSimulation: '2026-01-01T00:00:00.000Z',
    }));
    await sqliteStore(root).consolidation.saveParticles(saved);
    const base = cliApiContext(root, 'default');
    const gMemory = base.config.physics.gMemory + 7;
    const ctx = { ...base, config: { ...base.config, physics: { ...base.config.physics, gMemory } } };
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await handleStatus({ hippoRoot: root, tenantId: 'default', args: [], flags: {} }, ctx);
    const line = out.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('Physics:'));
    expect(line).toContain(physicsEnergyText({ count: 2, particles: saved }, gMemory));
  });
});

describe('inspect', () => {
  it('names no last use for a memory that was never retrieved', async () => {
    const root = makeRoot('inspect-last-use');
    const fresh = createMemory('never asked for');
    const used = { ...createMemory('asked for once'), retrievalCount: 1 };
    writeEntriesTogether(root, [fresh, used]);
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const { id } of [fresh, used]) {
      await handleInspect({ hippoRoot: root, tenantId: 'default', args: [id], flags: {} });
    }
    const lines = out.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.startsWith('Last retrieved:'))).toEqual([
      'Last retrieved:   never',
      expect.stringContaining(used.lastRetrieved),
    ]);
  });
});
