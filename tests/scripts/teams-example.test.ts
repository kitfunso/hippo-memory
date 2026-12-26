import { describe, expect, it } from 'vitest';
import {
  example,
  exportRecord,
  heatOf,
  traceRows,
  wallCells,
  wallData,
} from '../../website/src/content/teams-example.ts';
import { rng, stripPaths } from '../../website/src/lib/teams-art.ts';

const cells = wallCells(example, 7);
const count = (pick: (c: (typeof cells)[number]) => boolean) => cells.filter(pick).length;

describe('/teams example data', () => {
  it('draws 540 cells, the same on every build', () => {
    expect(cells).toHaveLength(540);
    expect(wallCells(example, 7)).toEqual(cells);
    expect(new Set(cells.map((c) => c.id)).size).toBe(540);
  });

  it('gives each project as many cells as it stores', () => {
    for (const r of example.storedByProject) expect(count((c) => c.project === r.project)).toBe(r.memories);
  });

  it('gives each chip as many cells as the person stored', () => {
    for (const p of example.people) expect(count((c) => c.author === p.name)).toBe(p.stored);
  });

  it('draws initials only for named people, and the heat steps follow the recalls', () => {
    for (const c of cells) {
      const person = example.people.find((p) => p.name === c.author);
      expect(c.initials).toBe(person?.kind === 'person' ? person.initials : null);
      expect(c.heat).toBe(heatOf(c.recalls));
    }
    expect([0, 1, 2, 4, 5, 9, 10].map(heatOf)).toEqual([0, 1, 2, 2, 3, 3, 4]);
  });

  it('puts the four picked memories on the wall with their own fields', () => {
    expect(example.picked).toHaveLength(4);
    for (const [k, m] of example.picked.entries()) {
      const c = cells.find((x) => x.pick === k);
      expect(c).toMatchObject({
        id: m.id,
        project: m.project,
        author: m.author,
        created: m.created,
        recalls: m.recalls,
        sessions: m.sessions,
        last: m.lastRecalled,
      });
    }
  });

  it('gives each picked memory two recallers that the audit rows show, the last one setting its last recalled time', () => {
    const minutes = (t: string) => t.split(':').slice(0, 2).join(':');
    for (const m of example.picked) {
      expect(m.recallers).toHaveLength(2);
      for (const [who, time] of m.recallers) {
        expect(who).not.toBe(m.author);
        expect(time >= m.created).toBe(true);
        expect(example.audit.some((a) => a.op === 'recall' && a.actor === who && minutes(a.time) === time)).toBe(true);
      }
      expect(m.lastRecalled).toBe(m.recallers[1][1]);
    }
    expect(example.picked[0].recallers).toEqual([
      ['Marcus Webb', '09:14'],
      ['ci: payments-api', '09:31'],
    ]);
  });

  it('gives each picked memory a log of its remember row and the recall rows of its recallers, all taken from the audit rows', () => {
    for (const [k, m] of example.picked.entries()) {
      const rows = traceRows(
        example,
        cells.find((x) => x.pick === k)!,
      );
      expect(rows).toHaveLength(3);
      expect(rows[0].slice(1)).toEqual([m.author, 'remember', m.id]);
      expect(rows[0][0].startsWith(m.created)).toBe(true);
      expect(rows.slice(1).map((r) => [r[1], r[0].slice(0, 5)])).toEqual(m.recallers.map(([who, time]) => [who, time]));
      for (const r of rows) {
        expect(
          example.audit.some((a) => a.time === r[0] && a.actor === r[1] && a.op === r[2] && a.target === r[3]),
        ).toBe(true);
      }
    }
    expect(cells.filter((c) => c.pick === null).every((c) => traceRows(example, c).length === 0)).toBe(true);
  });

  it('ships the cell data once, one record per cell in wall order', () => {
    const data = wallData(example, cells);
    expect(data.cells).toHaveLength(cells.length);
    for (const [i, [a, p, id, created, recalls, sessions, last, pick, recallers, trace]] of data.cells.entries()) {
      const c = cells[i];
      expect(a < 0 ? null : data.authors[a]).toBe(c.author);
      expect(data.projects[p]).toBe(c.project);
      expect([id, created, recalls, sessions, last, pick]).toEqual([
        c.id,
        c.created,
        c.recalls,
        c.sessions,
        c.last ?? 'none',
        c.pick ?? -1,
      ]);
      expect(recallers.map(([who, time]) => [data.authors[who], time])).toEqual(c.recallers);
      expect(trace.map(([time, who, op, target]) => [time, data.authors[who], op, target])).toEqual(
        traceRows(example, c),
      );
    }
    expect(JSON.parse(JSON.stringify(data))).toEqual(data);
  });

  it('draws the proof strip with 84, 26 and 12 tall lines', () => {
    const r = rng(7);
    const tall = [84, 26, 12].map((rate) => {
      const { tall: t, short } = stripPaths(rate, r);
      expect((t.match(/V100/g) ?? []).length + (short.match(/V100/g) ?? []).length).toBe(100);
      return (t.match(/M[\d.]+ 0V100/g) ?? []).length;
    });
    expect(tall).toEqual([84, 26, 12]);
  });

  it('holds no memory text, no role and no cost', () => {
    const json = JSON.stringify(example);
    for (const k of ['text', 'content', 'body', 'query', 'memory', 'role', 'cost', 'price']) {
      expect(json).not.toContain(`"${k}":`);
    }
    for (const m of example.picked) {
      expect(Object.keys(m).sort()).toEqual([
        'author',
        'created',
        'id',
        'lastRecalled',
        'project',
        'recallers',
        'recalls',
        'sessions',
      ]);
    }
    for (const a of example.audit) {
      expect(a.target).toMatch(/^(mem_[0-9a-f]{6}|query of \d+ characters|(ci: )?[\w-]+|\d+ key revoked)$/);
    }
  });

  it('maps each audit row to the nine export fields in order', () => {
    const rows = [...example.audit, example.removal].map((a, i) => exportRecord(a, i + 1));
    for (const r of rows) {
      expect(Object.keys(r)).toEqual(['schema', 'source', 'id', 'ts', 'tenant', 'actor', 'op', 'target', 'metadata']);
      expect(r).toMatchObject({ schema: 'hippo.audit.v1', source: 'hippo', tenant: 'acme' });
    }
    const of = (op: string) => rows.filter((r) => r.op === op).map((r) => [r.target, r.metadata]);
    expect(of('remember')[0]).toEqual(['mem_9b07d2', { kind: 'distilled' }]);
    expect(of('recall')[0]).toEqual([null, { query_length: 46 }]);
    expect(of('recall')[1]).toEqual([null, { query_length: 31 }]);
    expect(of('supersede')).toEqual([['mem_2e6b14', { newId: 'mem_9b07d2' }]]);
    expect(of('auth_create')).toEqual([[null, {}]]);
    expect(of('scim_user_patch')).toEqual([
      [null, {}],
      [null, {}],
    ]);
    expect(rows[2]).toMatchObject({ ts: '2026-12-15T09:14:31.000Z', actor: 'Marcus Webb' });
    expect(rows.every((r, i) => i === 0 || (r.id > rows[i - 1].id && r.ts > rows[i - 1].ts))).toBe(true);
  });

  it('states a fall that follows from the two rates', () => {
    const { hippo, holdout } = example.results.repeatsPer100;
    expect(Math.round((1 - hippo / holdout) * 1000) / 10).toBe(example.results.fellPct);
  });
});
