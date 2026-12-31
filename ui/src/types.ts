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

/** One KPI card; `series` is 91 daily cumulative points, oldest first (point 0 is the base at the window start, point 90 is now), or null when hippo recorded no history. */
export interface Kpi {
  id: 'total' | 'projects' | 'atRiskShare' | 'openConflicts' | 'embeddingCoverage';
  label: string;
  value: number;
  delta: string;
  series: number[] | null;
}

export interface Overview {
  /** Bumped on each rebuild and seeded from the wall clock, so ids keep rising across server restarts. */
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

export interface MemoryPage {
  snapshotId: number;
  total: number;
  offset: number;
  limit: number;
  counts: { all: number; risk: number; pinned: number; conflict: number };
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
  /** Absent in an answer from an older hippo, which a page left open across an update can meet. */
  source?: MemorySource;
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

// W2c board view: mirrors src/base/records/card.ts field for field, same nullability.
export type CardStatus = "backlog" | "ready" | "running" | "blocked" | "review" | "done" | "shelved";

export interface Card {
  id: string;
  title: string;
  status: CardStatus;
  assigneeRuntime: string | null;
  repo: string | null;
  contract: string | null;
  budget: number | null;
  leaseUntil: string | null;
  heartbeatAt: string | null;
  createdAt: string;
  updatedAt: string;
  tenantId: string;
  scope: string | null;
}

export interface CardRun {
  id: number;
  card: string;
  runtime: string;
  sessionId: string | null;
  started: string;
  ended: string | null;
  outcome: string | null;
}

export interface CardComment {
  id: number;
  cardId: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface CardDeps {
  parents: string[];
  children: string[];
}

/** Only the handoff fields the UI reads (src/base/session/handoff.ts's SessionHandoff has more). */
export interface CardHandoff {
  sessionId: string;
  summary: string;
  updatedAt: string;
}

export interface CardDetail {
  card: Card;
  deps: CardDeps;
  runs: CardRun[];
  comments: CardComment[];
  handoff: CardHandoff | null;
}

/** A card as the list returns it: its comment count and newest comment time ride along, and a reader takes a missing one as 0 and null. */
export interface CardListItem extends Card {
  commentCount?: number;
  lastCommentAt?: string | null;
}

export interface CardList {
  cards: CardListItem[];
  /** Present only when another page of cards follows; pass it back as `?cursor=`. */
  next_cursor?: string;
}

export type AskKind = "choice" | "text" | "gpu";
export type AskStatus = "open" | "answered" | "closed";

/** A question a waiting agent put to Keith, with only the fields the lane reads (src/base/records/ask.ts has more). */
export interface Ask {
  id: number;
  kind: AskKind;
  question: string;
  context: string | null;
  /** Choice only: 1 or 2 labels. */
  options: string[];
  /** Choice only: one of the options. */
  pick: string | null;
  /** Gpu only: the line that Keith types in the agent's window. */
  yesLine: string | null;
  /** The window that asks, which names the agent and its project. */
  sessionName: string;
  status: AskStatus;
  /** The label that Keith tapped, or his words. */
  answer: string | null;
  createdAt: string;
  /** The last check by the agent's waiter. */
  waiterAt: string | null;
}

export interface AskList {
  asks: Ask[];
}

/** A held item as GET /api/review gives it; another person's personal row carries no text. */
export interface ReviewItem {
  id: string;
  kind: 'junk' | 'merge' | 'promotion' | 'instruction' | 'lesson';
  reason: string;
  originalScope: string | null;
  quarantinedAt: string;
  contentPreview: string;
  content?: string;
  leadIn?: string;
  sourceChanged?: true;
  source?: { id: string; scope: string | null; project: string | null; askedBy: string };
}

export interface ReviewPage {
  items: ReviewItem[];
  next_cursor?: string;
}
