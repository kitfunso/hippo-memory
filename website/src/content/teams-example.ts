// Made-up data in the shape of the real admin report, for a team with directory sync (names come from it).
// It holds no memory text, because the report holds none. Every view that shows it says "Example data".
import { rng, shuffle } from '../lib/teams-art.ts';

export const example = {
  host: 'hippo.acme.example',
  seats: { used: 24, of: 50 },
  // Like the report's PersonRow, a row has no role. `spread` is how many of the person's memories sit in each project below.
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
  // The fields of the report's WallCell. "Next memory" cycles these four.
  picked: [
    { id: 'mem_4c1e9a', project: 'payments-api', author: 'Tom Okafor', created: '09:12', recalls: 14, sessions: 9, lastRecalled: '11:40' },
    { id: 'mem_9b07d2', project: 'web-checkout', author: 'Lena Fischer', created: '08:51', recalls: 8, sessions: 5, lastRecalled: '10:52' },
    { id: 'mem_51d8c0', project: 'data-pipeline', author: 'Marcus Webb', created: '09:18', recalls: 4, sessions: 3, lastRecalled: '10:07' },
    { id: 'mem_77ae31', project: 'infra', author: 'Priya Nair', created: '09:26', recalls: 11, sessions: 7, lastRecalled: '11:15' },
  ],
  // A recall keeps the length of its query and leaves out the text.
  audit: [
    { time: '09:12:04', actor: 'Tom Okafor', op: 'remember', target: 'mem_4c1e9a' },
    { time: '09:14:31', actor: 'Marcus Webb', op: 'recall', target: 'query of 46 characters' },
    { time: '09:20:10', actor: 'Priya Nair', op: 'key bind', target: 'payments-api' },
    { time: '09:26:48', actor: 'Aiko Tanaka', op: 'recall', target: 'query of 31 characters' },
    { time: '09:31:55', actor: 'ci: payments-api', op: 'recall', target: 'query of 72 characters' },
    { time: '09:40:02', actor: 'Lena Fischer', op: 'supersede', target: 'mem_9b07d2' },
    { time: '09:44:19', actor: 'Tom Okafor', op: 'recall', target: 'query of 58 characters' },
    { time: '09:47:18', actor: 'directory sync', op: 'deactivate user', target: '1 key revoked' },
  ],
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
}

// Where each picked memory sits among its project's cells, in picked order (the mockup's positions).
const PICKED_AT = [143, 76, 43, 26];
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const heatOf = (recalls: number): Heat => (recalls === 0 ? 0 : recalls === 1 ? 1 : recalls < 5 ? 2 : recalls < 10 ? 3 : 4);

/** All 540 cells in the mockup's order, from a seeded draw: the client draws nothing random. */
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
      };
    });
  });
}
