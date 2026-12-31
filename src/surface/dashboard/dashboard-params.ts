// One shared parser for every dashboard query and path field, so no route trusts `parseInt` or an
// unchecked id.

import { BadRequestError } from '../../base/errors/api-errors.js';
import type { AskReply } from '../../base/records/ask.js';
import { COMMENT_MAX, commentTextOrNull } from '../../base/records/card.js';
import { parseMemoryIdInput, type MemoryId } from '../../base/memory/memory-id.js';
import { LAYERS, type Chip } from '../../api/dashboard/live.js';
import type { LessonQuery } from '../../base/ports/store/dashboard-reads.js';
import { SORT_KEYS, type MemoryQuery } from '../../api/dashboard/queries.js';
import type { LessonOrigin } from '../../api/dashboard/types.js';
import { LESSON_ORIGINS } from '../../base/ports/store/dashboard-reads.js';
import {
  isJsonObject,
  isJsonString,
  knownOption,
  tryParseJson,
  type JsonValue,
} from '../../base/util/json.js';

/** A request field failed validation; the server answers 400 with this plain message. */
export class ParamError extends BadRequestError {}

const CHIPS: readonly Chip[] = ['all', 'risk', 'pinned', 'conflict'];
const MEMORY_ID = /^[A-Za-z0-9_-]+$/;
/** The ids a card can have; any other id is no card, so a route answers 404. */
export const CARD_ID = /^[A-Za-z0-9_-]+$/;
const INTEGER = /^-?\d+$/;
export const LIMIT_DEFAULT = 100;
export const LIMIT_MAX = 500;
export const SEARCH_MIN = 2;
export const SEARCH_MAX = 200;
const LESSONS_LIMIT_DEFAULT = 50;
const LESSONS_LIMIT_MAX = 500;
const LESSON_ORIGINS_DEFAULT = LESSON_ORIGINS.filter((origin) => origin !== 'auto');
const LESSON_DAYS = ['7', '30'] as const;

function integerParam(
  params: URLSearchParams,
  name: string,
  { fallback, min, max }: { fallback: number; min: number; max: number },
): number {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const n = INTEGER.test(raw.trim()) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ParamError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function choiceParam<T extends string>(
  params: URLSearchParams,
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const hit = knownOption(allowed, raw);
  if (hit === undefined) throw new ParamError(`${name} must be one of ${allowed.join(', ')}`);
  return hit;
}

function finiteParam(params: URLSearchParams, name: string): number | null {
  const raw = params.get(name);
  if (raw === null) return null;
  const n = raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(n)) throw new ParamError(`${name} must be a number`);
  return n;
}

function layersParam(params: URLSearchParams): number[] {
  const raw = params.get('layers');
  if (raw === null) return LAYERS.map((_, i) => i);
  const picked = new Set<number>();
  for (const part of raw.split(',')) {
    const i = LAYERS.findIndex((l) => l === part.trim());
    if (i === -1) throw new ParamError(`layers must be a comma list of ${LAYERS.join(', ')}`);
    picked.add(i);
  }
  return [...picked].sort((a, b) => a - b);
}

function rangeParam(params: URLSearchParams, lo: string, hi: string): [number, number] {
  const min = finiteParam(params, lo);
  const max = finiteParam(params, hi);
  if (min !== null && max !== null && min > max) {
    throw new ParamError(`${lo} must not exceed ${hi}`);
  }
  return [min ?? Number.NEGATIVE_INFINITY, max ?? Number.POSITIVE_INFINITY];
}

/** Search text for the memories route: shorter than the minimum means no filter; longer than the
 * maximum is a 400. */
function optionalSearch(params: URLSearchParams): string | null {
  const raw = params.get('q');
  if (raw === null) return null;
  const q = raw.trim();
  if (q.length > SEARCH_MAX) throw new ParamError(`q must be at most ${SEARCH_MAX} characters`);
  return q.length < SEARCH_MIN ? null : q.toLowerCase();
}

/** Parses and validates the query of `GET /api/projects/:key/memories`. */
export function parseMemoryQuery(params: URLSearchParams): MemoryQuery {
  const [amin, amax] = rangeParam(params, 'amin', 'amax');
  const [smin, smax] = rangeParam(params, 'smin', 'smax');
  const sort = choiceParam(params, 'sort', SORT_KEYS, 'strength');
  return {
    offset: integerParam(params, 'offset', { fallback: 0, min: 0, max: Number.MAX_SAFE_INTEGER }),
    limit: integerParam(params, 'limit', { fallback: LIMIT_DEFAULT, min: 1, max: LIMIT_MAX }),
    sort,
    // Weakest first by default, like the mockup; retrievals starts with the most.
    dir: choiceParam(params, 'dir', ['asc', 'desc'], sort === 'retrievals' ? 'desc' : 'asc'),
    chip: choiceParam(params, 'chip', CHIPS, 'all'),
    layers: layersParam(params),
    brush: { amin, amax, smin, smax },
    q: optionalSearch(params),
  };
}

function lessonOriginsParam(params: URLSearchParams): LessonOrigin[] {
  const raw = params.get('origins');
  if (raw === null) return [...LESSON_ORIGINS_DEFAULT];
  const picked = new Set<LessonOrigin>();
  for (const part of raw.split(',')) {
    const hit = knownOption(LESSON_ORIGINS, part.trim());
    if (hit === undefined) {
      throw new ParamError(`origins must be a comma list of ${LESSON_ORIGINS.join(', ')}`);
    }
    picked.add(hit);
  }
  return LESSON_ORIGINS.filter((origin) => picked.has(origin));
}

export function parseLessonsQuery(params: URLSearchParams): LessonQuery {
  const days = choiceParam(params, 'days', LESSON_DAYS, '7');
  return {
    days: days === '30' ? 30 : 7,
    origins: lessonOriginsParam(params),
    limit: integerParam(params, 'limit', {
      fallback: LESSONS_LIMIT_DEFAULT,
      min: 1,
      max: LESSONS_LIMIT_MAX,
    }),
  };
}

/** Search text for `GET /api/search`: 2 to 200 characters after trim, returned as typed
 * (trimmed). */
export function parseSearchText(params: URLSearchParams): string {
  const q = (params.get('q') ?? '').trim();
  if (q.length < SEARCH_MIN || q.length > SEARCH_MAX) {
    throw new ParamError(`q must be ${SEARCH_MIN} to ${SEARCH_MAX} characters`);
  }
  return q;
}

/** A memory id from a path segment. */
export function parseMemoryId(raw: string): MemoryId {
  if (!MEMORY_ID.test(raw)) throw new ParamError('Invalid memory id');
  return parseMemoryIdInput(raw);
}

/** The only fields a dashboard POST reads; `pinned` and `keep` of the wrong type arrive as undefined. */
export interface ActionBody {
  pinned?: boolean;
  keep?: string;
  /** A card comment's text as sent, so its own parser can name a wrong type. */
  body?: JsonValue;
  /** An ask answer: the label Keith tapped, or his words. */
  option?: string;
  text?: string;
  /** A held item's new text, and the live memory a merge puts it into. */
  content?: string;
  into?: string;
}

// The comment route's byte cap fits any comment of COMMENT_MAX units, escaped or not; a longer body gets a 413.
/** A card comment's text, trimmed: 1 to COMMENT_MAX UTF-16 units, the unit `String.length` counts. */
export function parseCommentText({ body }: ActionBody): string {
  if (body !== undefined && !isJsonString(body)) throw new ParamError('body must be a string');
  const text = commentTextOrNull(body ?? '');
  if (text === null) throw new ParamError(`body must be 1 to ${COMMENT_MAX} UTF-16 units`);
  return text;
}

/** An ask's answer: exactly one of a tapped label (`option`) or words (`text`); the store checks
 * the label against the ask and cleans the text. */
export function parseAnswer({ option, text }: ActionBody): AskReply {
  if (option !== undefined && text === undefined) return { option };
  if (text !== undefined && option === undefined) return { text };
  throw new ParamError('Send exactly one of option or text, as a string');
}

/** An ask id from a path segment, or null when it names no ask. */
export function parseAskId(raw: string): number | null {
  const n = INTEGER.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** Parses a POST body once at the boundary; an empty body is `{}` and invalid JSON is a 400. */
export function parseActionBody(text: string): ActionBody {
  const raw = tryParseJson(text === '' ? '{}' : text);
  if (raw === undefined) throw new ParamError('Body is not valid JSON');
  const pinned = isJsonObject(raw) ? raw.pinned : undefined;
  const keep = isJsonObject(raw) ? raw.keep : undefined;
  const body = isJsonObject(raw) ? raw.body : undefined;
  const option = isJsonObject(raw) ? raw.option : undefined;
  const words = isJsonObject(raw) ? raw.text : undefined;
  const content = isJsonObject(raw) ? raw.content : undefined;
  const into = isJsonObject(raw) ? raw.into : undefined;
  return {
    pinned: pinned === true || pinned === false ? pinned : undefined,
    keep: isJsonString(keep) ? keep : undefined,
    body,
    option: isJsonString(option) ? option : undefined,
    text: isJsonString(words) ? words : undefined,
    content: isJsonString(content) ? content : undefined,
    into: isJsonString(into) ? into : undefined,
  };
}

/** A conflict id from a path segment: a positive integer. */
export function parseConflictId(raw: string): number {
  const n = INTEGER.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) throw new ParamError('Invalid conflict id');
  return n;
}
