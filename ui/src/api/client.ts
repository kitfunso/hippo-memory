import type {
  Ask,
  AskList,
  CardComment,
  CardDetail,
  CardList,
  ForgetResult,
  Layer,
  LessonOrigin,
  LessonsPage,
  MemoryDetail,
  MemoryPage,
  Overview,
  ProjectDetail,
  ResolveResult,
  ReviewPage,
  SearchResult,
} from "../types";

const BASE = "";
// Past the server's 120 s request deadline, so a slow server still answers before the UI gives up.
const REQUEST_TIMEOUT_MS = 130_000;

export const ALL_LAYERS: readonly Layer[] = ["buffer", "episodic", "semantic", "trace"];

export type MemorySort = "content" | "layer" | "strength" | "retrievals" | "last" | "age" | "confidence" | "scope";
export type SortDir = "asc" | "desc";
export type Chip = "all" | "risk" | "pinned" | "conflict";

/** Query of the memory page route (plan 2.4); every field is optional and omitted when default. */
export interface MemoryPageQuery {
  offset?: number;
  limit?: number;
  sort?: MemorySort;
  dir?: SortDir;
  chip?: Chip;
  layers?: readonly Layer[];
  amin?: number;
  amax?: number;
  smin?: number;
  smax?: number;
  q?: string;
}

/** Options every read fetcher takes: abort signal and the Refresh-only rebuild flag. */
export interface ReadOptions {
  signal?: AbortSignal;
  fresh?: boolean;
}

/** A non-2xx response; `status` lets callers tell a 404 from a failure. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

interface ErrorBody {
  error?: string;
  message?: string;
}

async function failure(response: Response, path: string): Promise<ApiError> {
  const status = `${response.status} ${response.statusText}: ${path}`;
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    if (err instanceof DOMException && isAbort(err)) throw err;
    return new ApiError(response.status, `${status} (error body unreadable: ${String(err)})`);
  }
  let detail = "";
  try {
    const body: ErrorBody | null = JSON.parse(text);
    detail = body?.error ?? body?.message ?? "";
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  return new ApiError(response.status, detail || status);
}

// A plain controller, not AbortSignal.timeout/any, which Safari before 17.4 and Firefox before 124 lack.
async function request<T>(path: string, url: string, init: RequestInit, caller?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const cancel = (): void => controller.abort();
  if (caller?.aborted) cancel();
  caller?.addEventListener("abort", cancel);
  try {
    const response = await fetch(`${BASE}${url}`, { ...init, signal: controller.signal });
    if (!response.ok) throw await failure(response, path);
    return await response.json();
  } catch (err) {
    // Every browser rejects the abort as AbortError, which the views drop as a caller's cancel.
    if (!timedOut) throw err;
    throw new DOMException(`request timed out after ${REQUEST_TIMEOUT_MS / 1000} s: ${path}`, "TimeoutError");
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", cancel);
  }
}

async function get<T>(path: string, opts: ReadOptions = {}): Promise<T> {
  const url = opts.fresh ? `${path}${path.includes("?") ? "&" : "?"}fresh=1` : path;
  return request<T>(path, url, {}, opts.signal);
}

type ActionBody = Record<string, string | boolean | undefined>;

async function post<T>(path: string, body: ActionBody, keepalive: boolean): Promise<T> {
  return request<T>(path, path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive,
  });
}

/** Renders a caught fetch/parse error as UI text. Shared so App, Board and CardDialog stay in sync. */
export function errorMessage<T>(err: T): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when `err` is an aborted fetch, which is never shown to the user. */
export function isAbort(err: Error): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

/** Query string for the memory page; `layers` is left out when all four are on and never sent empty. */
export function memoryPageQueryString(query: MemoryPageQuery): string {
  const params = new URLSearchParams();
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.sort) params.set("sort", query.sort);
  if (query.dir) params.set("dir", query.dir);
  if (query.chip && query.chip !== "all") params.set("chip", query.chip);
  if (query.layers && query.layers.length > 0 && query.layers.length < ALL_LAYERS.length) {
    params.set("layers", ALL_LAYERS.filter((l) => query.layers!.includes(l)).join(","));
  }
  for (const key of ["amin", "amax", "smin", "smax"] as const) {
    const value = query[key];
    if (value !== undefined) params.set(key, String(value));
  }
  const q = query.q?.trim();
  if (q && q.length >= 2) params.set("q", q);
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** `GET /api/overview`. */
export function fetchOverview(opts?: ReadOptions): Promise<Overview> {
  return get<Overview>("/api/overview", opts);
}

/** `GET /api/projects/:key`. */
export function fetchProject(key: string, opts?: ReadOptions): Promise<ProjectDetail> {
  return get<ProjectDetail>(`/api/projects/${encodeURIComponent(key)}`, opts);
}

/** `GET /api/projects/:key/memories`: one page plus chip counts and the decay outlook. */
export function fetchMemoryPage(key: string, query: MemoryPageQuery, opts?: ReadOptions): Promise<MemoryPage> {
  return get<MemoryPage>(`/api/projects/${encodeURIComponent(key)}/memories${memoryPageQueryString(query)}`, opts);
}

export interface LessonsQuery extends ReadOptions {
  days: 7 | 30;
  origins: readonly LessonOrigin[];
  limit: number;
}

export function fetchLessons({ days, origins, limit, signal, fresh }: LessonsQuery): Promise<LessonsPage> {
  const params = new URLSearchParams({ days: String(days), origins: origins.join(","), limit: String(limit) });
  return get<LessonsPage>(`/api/lessons?${params.toString()}`, { signal, fresh });
}

/** `GET /api/memory/:id`: the drawer's detail. */
export function fetchMemory(id: string, opts?: ReadOptions): Promise<MemoryDetail> {
  return get<MemoryDetail>(`/api/memory/${encodeURIComponent(id)}`, opts);
}

/** `GET /api/search?q=`: `q` must be 2 to 200 characters. */
export function fetchSearch(q: string, opts?: ReadOptions): Promise<SearchResult> {
  return get<SearchResult>(`/api/search?q=${encodeURIComponent(q)}`, opts);
}

/** Options of the four actions; `keepalive` is for the commit on pagehide. */
export interface ActionOptions {
  keepalive?: boolean;
}

/** `POST /api/memory/:id/pin`. */
export function postPin(id: string, pinned: boolean, opts: ActionOptions = {}): Promise<MemoryDetail> {
  return post<MemoryDetail>(`/api/memory/${encodeURIComponent(id)}/pin`, { pinned }, opts.keepalive === true);
}

/** `POST /api/memory/:id/wrong`: sends `{}` so the JSON content type is accepted; answers the updated detail. */
export function postWrong(id: string, opts: ActionOptions = {}): Promise<MemoryDetail> {
  return post<MemoryDetail>(`/api/memory/${encodeURIComponent(id)}/wrong`, {}, opts.keepalive === true);
}

/** `POST /api/conflicts/:id/resolve`: keeps `keep`, weakens the other memory. */
export function postResolve(conflictId: number, keep: string, opts: ActionOptions = {}): Promise<ResolveResult> {
  return post<ResolveResult>(`/api/conflicts/${conflictId}/resolve`, { keep }, opts.keepalive === true);
}

/** `POST /api/memory/:id/forget`: sends `{}` so the JSON content type is accepted. */
export function postForget(id: string, opts: ActionOptions = {}): Promise<ForgetResult> {
  return post<ForgetResult>(`/api/memory/${encodeURIComponent(id)}/forget`, {}, opts.keepalive === true);
}

/** `GET /api/cards`, then each page its `next_cursor` names, joined into one list. */
export async function fetchCards(): Promise<CardList> {
  const cards: CardList["cards"] = [];
  let cursor: string | undefined;
  do {
    const path = cursor === undefined ? "/api/cards" : `/api/cards?cursor=${encodeURIComponent(cursor)}`;
    const page = await get<CardList>(path);
    cards.push(...page.cards);
    cursor = page.next_cursor;
  } while (cursor !== undefined);
  return { cards };
}

/** `GET /api/cards/:id`. */
export function fetchCardDetail(id: string): Promise<CardDetail> {
  return get<CardDetail>(`/api/cards/${encodeURIComponent(id)}`);
}

/** `POST /api/cards/:id/comments`: answers the comment as stored. */
export function postCardComment(id: string, body: string): Promise<CardComment> {
  return post<CardComment>(`/api/cards/${encodeURIComponent(id)}/comments`, { body }, false);
}

/** `GET /api/asks`: the asks that wait on Keith, and the answered ones their agent has not read yet, oldest first. */
export function fetchAsks(): Promise<AskList> {
  return get<AskList>("/api/asks");
}

/** `POST /api/asks/:id/answer` with the tapped label or the typed words: answers the ask as stored; a 409 means another answer came first. */
export function postAskAnswer(id: number, reply: { option: string } | { text: string }): Promise<Ask> {
  return post<Ask>(`/api/asks/${id}/answer`, reply, false);
}

/** `GET /api/review`: one page of held items, each with its whole text. */
export function fetchReview(cursor?: string, opts?: ReadOptions): Promise<ReviewPage> {
  const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  return get<ReviewPage>(`/api/review${query}`, opts);
}

export type ReviewVerb = "approve" | "reject" | "edit" | "merge";
export type ReviewBody = { content?: string; into?: string };
/** `refusedText`: whether hippo refuses the text of a rejected item from now on, how to lift that, and what stays. */
export type ReviewDone = { droppedLeadIn?: string; warnings?: string[]; refusedText?: string[] };

/** `POST /api/review/:id/:verb`: one decision on a held item; a refusal carries the server's text. */
export function postReview(id: string, verb: ReviewVerb, body: ReviewBody): Promise<ReviewDone> {
  return post<ReviewDone>(`/api/review/${encodeURIComponent(id)}/${verb}`, body, false);
}
