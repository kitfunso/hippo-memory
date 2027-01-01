export type Layer = 'buffer' | 'episodic' | 'semantic' | 'trace';
export type Band = 'pinned' | 'strong' | 'fading' | 'atRisk';
export type ProjectKind = 'project' | 'global' | 'unassigned';

/** One origin project's aggregates; `key` is `p:<name>`, `global` or `unassigned`. */
export interface ProjectSummary {
  key: string;
  name: string;
  kind: ProjectKind;
  live: number;
  atRisk: number;
  share: number;
  pinned: number;
  embedded: number;
  openConflicts: number;
  lastRetrievedDays: number | null;
  bands: Record<Band, number>;
  layers: Record<Layer, number>;
}

/** One KPI card; `series` is 91 daily cumulative points, oldest first (point 0 is the base at
 * the window start, point 90 is now) so `last - first` over any range plus one points is exact;
 * null when hippo recorded no history. */
export interface Kpi {
  id: 'total' | 'projects' | 'atRiskShare' | 'openConflicts' | 'embeddingCoverage';
  label: string;
  value: number;
  delta: string;
  series: number[] | null;
}

export interface Overview {
  /** Bumped on each rebuild and seeded from the wall clock, so ids keep rising across server
   * restarts. */
  snapshotId: number;
  generatedAt: string;
  total: number;
  excluded: { superseded: number; archived: number; quarantined: number };
  embeddingCoverage: number | null;
  kpis: Kpi[];
  projects: ProjectSummary[];
  mostAtRisk: string[];
  mostConflicts: string[];
}

export interface ScatterPoints {
  mode: 'points';
  maxAgeDays: number;
  points: [number, number, number, number][];
  ids: string[];
}

export interface ScatterGrid {
  mode: 'grid';
  maxAgeDays: number;
  cols: 64;
  rows: 32;
  cells: [number[], number[], number[], number[]];
}

export interface ProjectDetail {
  snapshotId: number;
  summary: ProjectSummary;
  scatter: ScatterPoints | ScatterGrid;
}

export interface DecayOutlook {
  now: [number, number, number];
  in7d: [number, number, number];
  in30d: [number, number, number];
  pinned: number;
}

export interface MemoryRow {
  id: string;
  content: string;
  truncated: boolean;
  layer: Layer;
  band: Band;
  strength: number;
  retrievals: number;
  lastRetrievedDays: number;
  ageDays: number;
  confidence: string;
  scope: string | null;
  pinned: boolean;
  wrong: boolean;
  inConflict: boolean;
}

/** Memory counts for each chip over the filtered set. */
export interface ChipCounts {
  all: number;
  risk: number;
  pinned: number;
  conflict: number;
}

export interface MemoryPage {
  snapshotId: number;
  total: number;
  offset: number;
  limit: number;
  counts: ChipCounts;
  decay: DecayOutlook;
  rows: MemoryRow[];
}

export interface MemoryConflictDetail {
  id: number;
  reason: string;
  score: number;
  other: { id: string; content: string; strength: number; retrievals: number };
}

export interface MemorySource {
  /** Plain words for a person: what made this memory. */
  words: string;
  /** Its chat, and whether the chat's file is still on the computer that runs the hub; null where that is not known. */
  chat: { id: string; day: string; fileHere: boolean | null } | null;
  /** The memories it was made from that this reader may open. */
  madeFrom: string[];
}

export interface MemoryDetail {
  snapshotId: number;
  id: string;
  content: string;
  leadIn?: string;
  layer: Layer;
  band: Band;
  tags: string[];
  strength: number;
  strength7d: number;
  strength30d: number;
  halfLifeDays: number;
  retrievals: number;
  lastRetrieved: string;
  created: string;
  source: MemorySource;
  ageDays: number;
  schemaFit: number;
  valence: string;
  confidence: string;
  agedOut: boolean;
  pinned: boolean;
  wrong: boolean;
  projectKey: string;
  projectName: string;
  scope: string | null;
  tenant: string;
  kind: string;
  embedded: boolean;
  conflicts: MemoryConflictDetail[];
}

export interface SearchResult {
  snapshotId: number;
  q: string;
  total: number;
  hits: Record<string, number>;
  nameMatches: { key: string; name: string; live: number }[];
}

export type LessonOrigin = 'rule' | 'mistake' | 'written' | 'teammate' | 'auto';

export interface LessonRow extends MemoryRow {
  origin: LessonOrigin;
  sourceWords: string | null;
  projectKey: string;
  projectName: string;
  created: string;
  cameBack: { times: number; sessions: number } | null;
}

export interface LessonsPage {
  snapshotId: number;
  storeEmpty: boolean;
  days: 7 | 30;
  origins: LessonOrigin[];
  counts: Record<LessonOrigin, number>;
  mistakes: { total: number; linked: number; cameBack: number };
  rows: LessonRow[];
  total: number;
  limit: number;
}

/** Body of `POST /api/conflicts/:id/resolve` on success. */
export interface ResolveResult {
  ok: true;
  conflictId: number;
  keptId: string;
  weakenedId: string;
}

/** Body of `POST /api/memory/:id/forget` on success. */
export interface ForgetResult {
  ok: true;
  id: string;
  /** The files that can hold the forgotten words until that store's next sleep. */
  fileCleanLater?: readonly { readonly store: 'project' | 'global'; readonly reason: string }[];
}
