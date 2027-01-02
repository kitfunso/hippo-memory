/** What `gh` says about a branch's failed checks, read into plain data and plain text. No IO. */

import { stripVTControlCharacters } from 'node:util';
import { maskEmails, redactSecretsWide } from '../../base/util/secret-detect.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';
import {
  isJsonNumber,
  isJsonObject,
  isJsonString,
  tryParseJson,
  type JsonValue,
} from '../../base/util/json.js';

/** Events whose run is the branch's own work; others can run on the user's commit with a stranger's input. */
const OWN_EVENTS: readonly string[] = ['push', 'pull_request', 'schedule', 'workflow_dispatch'];
const NAME_CHARS = 100;
const LISTED_RUNS = 30;
/** A job's output row: `job TAB step TAB [BOM][time ]text`; the later rows of one error have no time. */
const ROW = /^([^\t]*)\t[^\t]*\t\uFEFF?(\d{4}-\d\d-\d\dT[\d:.]+Z ?)?(.*)$/s;
const MARK = /##\[[^\]]*\]/g;
const CONTROLS = /[^\P{Cc}\t\n]/gu;

export interface CheckRun {
  readonly id: number;
  readonly sha: string;
  readonly workflow: string;
  /** The other repository its commit came from, lower case; null for a run of this repository. */
  readonly fork: string | null;
}

/** One run hippo has read; `saved` names the commit and workflow of a note it tried to save. */
export type ReadRun = { readonly id: number; readonly saved?: string };

/** `gh run list` does not say which repository a run came from, so this asks the API. */
export function runListArgs(branch: string): string[] {
  const query = `branch=${encodeURIComponent(branch)}&status=failure&per_page=${LISTED_RUNS}`;
  const fields =
    'id, sha: .head_sha, workflow: .name, event, updatedAt: .updated_at, ' +
    'repo: .repository.full_name, from: .head_repository.full_name';
  const url = `repos/{owner}/{repo}/actions/runs?${query}`;
  return ['api', url, '--jq', `[.workflow_runs[] | {${fields}}]`];
}

/** The `owner/name` of each remote that `git remote -v` lists, lower case. */
export function remoteRepos(text: string): Set<string> {
  const remotes = text.matchAll(/[/:]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?\s+\(fetch\)/g);
  return new Set([...remotes].map(([, name = '']) => name.toLowerCase()));
}

/** Colour codes go: one can stand inside a token. Other controls become a space, so that none
 * glues a word to the key behind it. */
const withoutControls = (text: string): string =>
  stripVTControlCharacters(text).replace(CONTROLS, ' ');

// Secrets before addresses: the other order eats the `@host` that a URL password is found by.
const maskAll = (text: string): string => maskEmails(redactSecretsWide(text));

function checkRun(row: JsonValue, sinceMs: number): CheckRun[] {
  if (!isJsonObject(row)) return [];
  const { id, sha, event, updatedAt, workflow: name, repo, from } = row;
  if (!isJsonNumber(id) || !Number.isSafeInteger(id) || id <= 0) return [];
  if (!isJsonString(sha) || !/^[0-9a-f]{40}$/.test(sha)) return [];
  if (!isJsonString(event) || !OWN_EVENTS.includes(event)) return [];
  if (!isJsonString(updatedAt) || !(Date.parse(updatedAt) >= sinceMs)) return [];
  const line = isJsonString(name) ? withoutControls(name).replace(/\s+/g, ' ').trim() : '';
  const workflow = truncateCodePointSafe(maskAll(line), NAME_CHARS) || 'check';
  // A fork that was deleted has no name, and no remote has the empty one.
  const source = isJsonString(from) ? from : '';
  const fork = source && source === repo ? null : source.toLowerCase();
  return [{ id, sha, workflow, fork }];
}

/** The runs worth reading, newest first as gh lists them; null when the text is no run list. */
export function parseRunList(text: string, sinceMs: number): CheckRun[] | null {
  const rows = tryParseJson(text);
  return Array.isArray(rows) ? rows.flatMap((row) => checkRun(row, sinceMs)) : null;
}

interface LogRow {
  readonly job: string;
  readonly timed: boolean;
  readonly text: string;
}

function logRow(line: string): LogRow {
  const [, job = '', time, text = line] = ROW.exec(line) ?? [];
  return { job, timed: time !== undefined, text };
}

/** Each job's rows up to its last `##[error]` and that error's untimed rows: what follows is clean-up. */
function cutAfterLastError(rows: readonly LogRow[]): LogRow[] {
  const end = new Map<string, number>();
  rows.forEach((row, at) => {
    if (row.text.includes('##[error]')) end.set(row.job, at);
    else if (!row.timed && end.get(row.job) === at - 1) end.set(row.job, at);
  });
  return rows.filter((row, at) => at <= (end.get(row.job) ?? rows.length));
}

/** The log without what GitHub puts around each line, its secrets masked before anything cuts it. */
export function plainCheckLog(raw: string): string {
  const clean = withoutControls(raw.replace(/\r\n/g, '\n'));
  const text = cutAfterLastError(clean.split('\n').map(logRow))
    .map((row) => row.text.replace(MARK, ''))
    .filter((line) => line.trim() !== '')
    .join('\n');
  return maskAll(text);
}

export function exitCodeOf(log: string): number {
  const codes = [...log.matchAll(/Process completed with exit code (\d+)/g)];
  return Number(codes.at(-1)?.[1] ?? 1);
}

/** The errors a second try cannot mend: the log expired, or it is larger than hippo takes in. */
export function logIsGone(error: string): boolean {
  return /log not found|HTTP 410|too large/i.test(error);
}

function readRun(entry: JsonValue): ReadRun[] {
  if (!isJsonObject(entry) || !isJsonNumber(entry.id)) return [];
  if (entry.saved === undefined) return [{ id: entry.id }];
  return isJsonString(entry.saved) ? [{ id: entry.id, saved: entry.saved }] : [];
}

/** The runs named in hippo's own file; null when the file holds anything else. */
export function parseReadRuns(text: string): ReadRun[] | null {
  const held = tryParseJson(text);
  const runs = isJsonObject(held) ? held.runs : undefined;
  if (!Array.isArray(runs)) return null;
  const read = runs.flatMap(readRun);
  return read.length === runs.length ? read : null;
}
