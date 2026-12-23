import { rng, shuffle } from '../lib/teams-art.ts';

export const example = {
  host: 'hippo.acme.example',
  seats: { used: 24, of: 50 },
  people: [
    { name: 'Priya Nair', initials: 'PN', kind: 'person', stored: 41, recalled: 31, last: '2 min ago', spread: [10, 6, 6, 5, 14] },
    { name: 'Tom Okafor', initials: 'TO', kind: 'person', stored: 37, recalled: 40, last: 'just now', spread: [19, 6, 4, 5, 3] },
    { name: 'Lena Fischer', initials: 'LF', kind: 'person', stored: 29, recalled: 27, last: '11 min ago', spread: [4, 16, 2, 7, 0] },
    { name: 'Marcus Webb', initials: 'MW', kind: 'person', stored: 22, recalled: 35, last: '4 min ago', spread: [4, 2, 14, 0, 2] },
    { name: 'Aiko Tanaka', initials: 'AT', kind: 'person', stored: 0, recalled: 9, last: '1 h ago', spread: [0, 0, 0, 0, 0] },
    { name: 'ci: payments-api', initials: 'CI', kind: 'workload', stored: 6, recalled: 14, last: '19 min ago', spread: [6, 0, 0, 0, 0] },
  ],
  storedByProject: [
    { project: 'payments-api', memories: 186 },
    { project: 'web-checkout', memories: 142 },
    { project: 'data-pipeline', memories: 97 },
    { project: 'mobile-app', memories: 64 },
    { project: 'infra', memories: 51 },
  ],
  picked: [
    { id: 'mem_4c1e9a', project: 'payments-api', author: 'Tom Okafor', created: '09:12', recalls: 14, sessions: 9, lastRecalled: '09:31', recallers: [['Marcus Webb', '09:14'], ['ci: payments-api', '09:31']] },
    { id: 'mem_9b07d2', project: 'web-checkout', author: 'Lena Fischer', created: '09:11', recalls: 8, sessions: 5, lastRecalled: '09:26', recallers: [['Marcus Webb', '09:14'], ['Aiko Tanaka', '09:26']] },
    { id: 'mem_51d8c0', project: 'data-pipeline', author: 'Marcus Webb', created: '09:18', recalls: 4, sessions: 3, lastRecalled: '09:44', recallers: [['Aiko Tanaka', '09:26'], ['Tom Okafor', '09:44']] },
    { id: 'mem_77ae31', project: 'infra', author: 'Priya Nair', created: '09:26', recalls: 11, sessions: 7, lastRecalled: '09:44', recallers: [['ci: payments-api', '09:31'], ['Tom Okafor', '09:44']] },
  ],
  audit: [
    { time: '09:11:40', actor: 'Lena Fischer', op: 'remember', target: 'mem_9b07d2' },
    { time: '09:12:04', actor: 'Tom Okafor', op: 'remember', target: 'mem_4c1e9a' },
    { time: '09:14:31', actor: 'Marcus Webb', op: 'recall', target: 'query of 46 characters' },
    { time: '09:18:22', actor: 'Marcus Webb', op: 'remember', target: 'mem_51d8c0' },
    { time: '09:20:10', actor: 'Priya Nair', op: 'key create', target: 'ci: payments-api' },
    { time: '09:26:12', actor: 'Priya Nair', op: 'remember', target: 'mem_77ae31' },
    { time: '09:26:48', actor: 'Aiko Tanaka', op: 'recall', target: 'query of 31 characters' },
    { time: '09:31:55', actor: 'ci: payments-api', op: 'recall', target: 'query of 72 characters' },
    { time: '09:40:02', actor: 'Lena Fischer', op: 'supersede', target: 'mem_2e6b14' },
    { time: '09:44:19', actor: 'Tom Okafor', op: 'recall', target: 'query of 58 characters' },
    { time: '09:47:18', actor: 'directory sync', op: 'deactivate user', target: '1 key revoked' },
  ],
  removal: { time: '09:52:40', actor: 'directory sync', op: 'deactivate user', target: 'Tom Okafor, 1 key revoked' },
  results: {
    days: 7,
    developers: 24,
    sessions: 1184,
    withoutHippo: 237,
    repeatsPer100: { hippo: 11.8, holdout: 25.4 },
    fellPct: 53.5,
    rangePct: [41.2, 63.9],
  },
} as const;

export type Example = typeof example;

// The product's own export record for an audit row: these fields, in this order.
export function exportRecord(row: { time: string; actor: string; op: string; target: string }, id: number) {
  const memory = row.op === 'remember' || row.op === 'supersede';
  const op = row.op === 'key create' ? 'auth_create' : row.op === 'deactivate user' ? 'scim_user_patch' : row.op;
  const metadata: Record<string, string | number> =
    row.op === 'remember' ? { kind: 'distilled' }
    : row.op === 'recall' ? { query_length: Number(/\d+/.exec(row.target)![0]) }
    : row.op === 'supersede' ? { newId: 'mem_9b07d2' }
    : {};
  return { schema: 'hippo.audit.v1', source: 'hippo', id, ts: `2026-12-15T${row.time}.000Z`, tenant: 'acme', actor: row.actor, op, target: memory ? row.target : null, metadata };
}
export type Heat = 0 | 1 | 2 | 3 | 4;

export interface WallCell {
  id: string;
  project: string;
  author: string | null;
  initials: string | null;
  heat: Heat;
  recalls: number;
  sessions: number;
  created: string;
  last: string | null;
  pick: number | null;
  recallers: readonly (readonly [person: string, time: string])[];
}

const PICKED_AT = [143, 76, 43, 26];
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const heatOf = (recalls: number): Heat => (recalls === 0 ? 0 : recalls === 1 ? 1 : recalls < 5 ? 2 : recalls < 10 ? 3 : 4);

type WallRow = [author: number, project: number, id: string, created: string, recalls: number, sessions: number, last: string, pick: number, recallers: [person: number, time: string][], trace: [time: string, person: number, op: string, target: string][]];

// The audit rows of one picked memory: its remember row and the recall rows of its recallers.
export const traceRows = (ex: Example, c: WallCell): [time: string, person: string, op: string, target: string][] =>
  c.pick === null
    ? []
    : ex.audit
        .filter((a) => (a.op === 'remember' && a.target === c.id) || (a.op === 'recall' && c.recallers.some(([who, at]) => who === a.actor && a.time.startsWith(at))))
        .map((a): [string, string, string, string] => [a.time, a.actor, a.op, a.target]);

export function wallData(ex: Example, cells: WallCell[]) {
  const authors: string[] = ex.people.map((p) => p.name);
  const projects: string[] = ex.storedByProject.map((r) => r.project);
  return {
    authors,
    projects,
    anon: 'Another developer',
    cells: cells.map((c): WallRow => [
      c.author === null ? -1 : authors.indexOf(c.author),
      projects.indexOf(c.project),
      c.id,
      c.created,
      c.recalls,
      c.sessions,
      c.last ?? 'none',
      c.pick ?? -1,
      c.recallers.map(([name, time]): [number, string] => [authors.indexOf(name), time]),
      traceRows(ex, c).map(([time, name, op, target]): [string, number, string, string] => [time, authors.indexOf(name), op, target]),
    ]),
  };
}

export function wallCells(ex: Example, seed: number): WallCell[] {
  const rnd = rng(seed);
  let n = 0;
  return ex.storedByProject.flatMap((r, ri) => {
    const drawn = Array.from({ length: r.memories }, (_, i): Heat => {
      const x = rnd() + 0.16 * Math.sin(i / 9 + ri * 2);
      return x < 0.14 ? 0 : x < 0.5 ? 1 : x < 0.8 ? 2 : x < 0.96 ? 3 : 4;
    });
    const authors: (string | null)[] = drawn.map(() => null);
    const pickAt = new Map<number, number>();
    ex.picked.forEach((m, k) => {
      if (m.project !== r.project) return;
      authors[PICKED_AT[k]] = m.author;
      pickAt.set(PICKED_AT[k], k);
    });
    const free = shuffle(drawn.flatMap((_, i) => (authors[i] === null ? [i] : [])), rnd);
    for (const p of ex.people) {
      const have = ex.picked.filter((m) => m.project === r.project && m.author === p.name).length;
      for (let k = have; k < p.spread[ri]; k++) {
        const i = free.pop();
        if (i === undefined) throw new Error(`wall: ${r.project} has no room for ${p.name}`);
        authors[i] = p.name;
      }
    }
    return drawn.map((h, i): WallCell => {
      const idx = n++;
      const k = pickAt.get(i);
      const m = k === undefined ? undefined : ex.picked[k];
      const recalls = m ? m.recalls : [0, 1, 2 + (idx % 3), 5 + (idx % 5), 10 + (idx % 9)][h];
      const at = 8 * 60 + 30 + ((idx * 37) % 150);
      const person = ex.people.find((p) => p.name === authors[i]);
      return {
        id: m ? m.id : `mem_${((idx + 1) * 2654435761 & 0xffffff).toString(16).padStart(6, '0')}`,
        project: r.project,
        author: authors[i],
        initials: person?.kind === 'person' ? person.initials : null,
        heat: heatOf(recalls),
        recalls,
        sessions: m ? m.sessions : recalls === 0 ? 0 : Math.max(1, Math.round(recalls * 0.65)),
        created: m ? m.created : clock(at),
        last: m ? m.lastRecalled : recalls === 0 ? null : clock(Math.min(at + 20 + ((idx * 53) % 120), 11 * 60 + 45)),
        pick: k ?? null,
        recallers: m ? m.recallers : [],
      };
    });
  });
}
