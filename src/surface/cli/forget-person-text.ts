// The words of `hippo forget --person` and `--undo`.
import * as path from 'node:path';
import type { PersonForgotten, PersonLook } from '../../api/memories/forget-person.js';
import type { PersonFound, PersonQuery } from '../../base/ports/store/person.js';
import type { Change, UndoResult } from '../../base/ports/store/undo.js';
import { loneWords } from '../../base/records/person-name.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { plural } from '../../base/util/format.js';
import { plainLine } from '../../base/util/log.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import type { PersonRun } from '../../host/undo-file.js';
import type { PersonFile } from '../../infra/files/person-files.js';

/** What the words need of a store folder. */
interface Named {
  readonly root: string;
  readonly name: string;
  readonly isGlobal: boolean;
  /** Git tracks its files, so older texts stand in the history. */
  readonly inGit: boolean;
}

export interface FolderLook<F extends Named = Named> {
  readonly folder: F;
  readonly alsoGo: readonly string[];
  /** The user keeps a note, so its text files may hold the name. */
  readonly keeps: boolean;
  readonly found: PersonLook;
  readonly files: readonly PersonFile[];
}

/** A known project whose store could not be searched, and the error in words without the name. */
export interface UnreadFolder {
  readonly name: string;
  readonly why: string;
}

/** What a folder with no database holds. */
export const NOTHING_FOUND: PersonLook = {
  hits: [],
  goes: [],
  rows: [],
  keys: 0,
  mergedIds: [],
  recorded: [],
  oneWord: 0,
  personal: 0,
  personalOwn: 0,
  rewriteDue: false,
  copies: [],
  promoted: [],
};
export const NOTHING_REMOVED: PersonForgotten = {
  removedIds: [],
  changed: {},
  keys: 0,
  rewritten: true,
  left: NOTHING_FOUND,
};

export interface FolderDone<F extends Named = Named> {
  readonly look: FolderLook<F>;
  /** `busy` and `failed`: nothing changed there. `unsearched`: deleted, but too busy to be searched
   * again. `files`: deleted, but its text files were not cleaned. `left`: a second search still found
   * a place to clean. */
  readonly state: 'done' | 'busy' | 'failed' | 'unsearched' | 'files' | 'left';
  readonly why?: string;
  readonly removed?: PersonForgotten;
  readonly filesGone: readonly string[];
  /** The files that name the person now. */
  readonly files: readonly PersonFile[];
}

export interface FolderUndone {
  readonly name: string;
  readonly state: 'done' | 'busy' | 'failed' | 'gone';
  readonly why?: string;
  readonly filesGone: readonly string[];
  readonly changes: readonly Change[];
  readonly result?: UndoResult;
}

const SHOWN_NOTES = 2;
const NOTE_CHARS = 60;

// The words for a table's rows; another table is named as it is.
const RECORD_WORDS = new Map([
  ['agent_asks', 'question'],
  ['api_keys', 'API key'],
  ['card_comments', 'card comment'],
  ['card_runs', 'card run'],
  ['cards', 'card'],
  ['compactions', 'chat summary'],
  ['customer_notes', 'customer note'],
  ['decisions', 'decision'],
  ['dormant_memories', 'faded note'],
  ['entities', 'graph name'],
  ['goal_stack', 'goal'],
  ['incidents', 'incident'],
  ['memories', 'note'],
  ['memory_conflicts', 'conflict'],
  ['policies', 'policy'],
  ['predictions', 'prediction'],
  ['processes', 'process'],
  ['project_briefs', 'project brief'],
  ['raw_archive', 'archived note'],
  ['recall_traces', 'recall trace'],
  ['rejected_values', 'rejection'],
  ['session_events', 'session event'],
  ['session_handoffs', 'handoff'],
  ['skills', 'skill'],
  ['task_snapshots', 'task'],
  ['working_memory', 'working memory entry'],
]);
const MANY = new Map([
  ['chat summary', 'chat summaries'],
  ['policy', 'policies'],
  ['process', 'processes'],
  ['working memory entry', 'working memory entries'],
]);

const isNote = (table: string): boolean => table === 'memories' || table === 'dormant_memories';
const RULE_PAGE = 'rule-page.json';
const isPage = ({ file, fate }: PersonFile): boolean => file === RULE_PAGE && fate === 'rewrite';
const isBackup = (file: string): boolean => file.startsWith('backups/');
/** The only undo files that a delete lists are those of removed projects. */
const isProjectUndo = (file: string): boolean => file.startsWith('undo/');
const isSpooled = (file: string): boolean => /^compactions-spool\/.*\.json$/.test(file);
const sum = <T>(items: readonly T[], of: (item: T) => number): number =>
  items.reduce((total, item) => total + of(item), 0);

function recordWords(table: string, n: number): string {
  const word = RECORD_WORDS.get(table);
  if (word === undefined) return `${plural(n, 'row')} of ${table}`;
  return plural(n, word, MANY.get(word));
}

/** The rows that would change, by table. */
function changing({ hits, goes }: PersonFound): Map<string, Set<string>> {
  const off = new Set(goes);
  const rows = new Map<string, Set<string>>();
  for (const { table, id, action } of hits) {
    if (action === 'stays' || (isNote(table) && off.has(id))) continue;
    rows.set(table, (rows.get(table) ?? new Set()).add(id));
  }
  return rows;
}

const deletedFiles = (files: readonly PersonFile[]): PersonFile[] =>
  files.filter(({ fate }) => fate === 'delete');

interface Searched extends Pick<FolderLook, 'files' | 'keeps'> {
  readonly found: PersonFound;
}

/** The files that a delete still has to clean. A file that hippo writes again from its rows is one
 * only when no row, and no note that stays, still says the name: else it would be work for ever. */
function filesToClean({ found, files, keeps }: Searched, stopped = false): PersonFile[] {
  const others = found.personal + found.personalOwn;
  const rowsSay = keeps || others > 0 || found.hits.some(({ table }) => table !== 'audit_log');
  return files.filter(
    (one) =>
      one.fate === 'unread' ||
      one.fate === 'delete' ||
      isSpooled(one.file) ||
      isPage(one) ||
      (one.fate === 'rewrite' && one.file !== RULE_PAGE && (stopped || !rowsSay)),
  );
}

/** How many places a delete would still change; the one answer to "is there work left". */
export function placesToClean(look: Searched, stopped = false): number {
  const rows = sum([...changing(look.found).values()], (ids) => ids.size);
  return look.found.goes.length + rows + filesToClean(look, stopped).length;
}

/** True when a delete has work in this store; `stopped` when it goes on with a run. */
export const isToDo = (look: Searched, stopped: boolean): boolean =>
  (stopped && look.found.rewriteDue) || placesToClean(look, stopped) > 0;

/** Rows by table over all stores, without the notes. */
function recordsOf(looks: readonly FolderLook[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [table, ids] of looks.flatMap(({ found }) => [...changing(found)])) {
    if (!isNote(table)) counts.set(table, (counts.get(table) ?? 0) + ids.size);
  }
  return counts;
}

export interface LookOptions {
  readonly unread: readonly UnreadFolder[];
  readonly all: boolean;
}

export function lookText(
  looks: readonly FolderLook[],
  query: PersonQuery,
  { all, unread }: LookOptions,
): string {
  const rows = looks.flatMap(({ found }) => found.rows);
  const own = rows.filter((row) => !row.made);
  const files = looks.flatMap((look) => look.files);
  const records = recordsOf(looks);
  const spooled = files.filter(({ file }) => isSpooled(file)).length;
  const deleted = deletedFiles(files);
  const copies = deleted.filter(({ file }) => isBackup(file)).length;
  const pages = files.filter(isPage).length;
  const again = looks.flatMap((look) => filesToClean(look)).filter((one) => one.fate === 'rewrite');
  const stale = again.length - pages;
  const places =
    rows.length + deleted.length + spooled + pages + stale + sum([...records.values()], (n) => n);
  const shown = own.slice(0, all ? undefined : SHOWN_NOTES);
  const lines = [`This name is in ${plural(places, 'place')}. Nothing is changed.`, ''];
  const goes = [
    ...shown.map(noteLine),
    ...count(own.length - shown.length, (n) => `… ${plural(n, 'more note')} (--all shows them)`),
    ...count(rows.length - own.length, (n) => `${plural(n, 'note')} that hippo made from these`),
    ...count(
      copies,
      (n) => `${plural(n, 'older copy', 'older copies')} of the store (undo does not return it)`,
    ),
    ...leftFileLines(deleted, copies),
    ...count(
      spooled,
      (n) => `${plural(n, 'chat summary', 'chat summaries')} that waits to be saved`,
    ),
  ];
  if (goes.length > 0) lines.push('Goes', ...goes.map(indent));
  const staying = [
    ...[...records].map(([table, n]) => recordWords(table, n)),
    ...count(pages, (n) => plural(n, 'rule page')),
    ...count(stale, (n) => `${plural(n, 'text file')} that hippo writes again`),
  ];
  if (staying.length > 0) lines.push('Stays, without the name', indent(staying.join(', ')));
  lines.push(...promotedLines(looks), ...idLines(looks, query), ...hintLines(looks, query, shown));
  lines.push(...unread.map(unreadLine), ...looks.flatMap(unreadFiles));
  return lines.join('\n');
}

/** The files that go for good beside the older copies of the store. */
function leftFileLines(deleted: readonly PersonFile[], copies: number): string[] {
  const undos = deleted.filter(({ file }) => isProjectUndo(file)).length;
  return [
    ...count(
      undos,
      (n) => `${plural(n, 'undo file')} of removed projects (undo does not return it)`,
    ),
    ...count(
      deleted.length - copies - undos,
      (n) => `${plural(n, 'old log or left file')} (undo does not return it)`,
    ),
  ];
}

function unreadFiles({ folder, files }: FolderLook): string[] {
  return files
    .filter(({ fate }) => fate === 'unread')
    .map(({ file }) => `! ${unreadFile(folder, file)}`);
}

const unreadFile = (folder: Named, file: string): string =>
  `${folder.name}: ${plainLine(file)} could not be read, and can still hold the name`;

function noteLine({ id, content, tags }: PersonFound['rows'][number]): string {
  // A stored text could move the cursor and rewrite the list that a person says yes to.
  const text = truncateWithEllipsis(plainLine(content.replace(/\s+/g, ' ')), NOTE_CHARS, '…');
  return `${id}  ${framedText(tags, text)}`;
}

const unreadLine = ({ name, why }: UnreadFolder): string =>
  `! ${name} could not be searched: ${why}`;

const indent = (line: string): string => `  ${line}`;
const count = (n: number, words: (n: number) => string): string[] => (n > 0 ? [words(n)] : []);

/** A promoted copy goes only when it holds the name itself. */
function promotedLines(looks: readonly FolderLook[]): string[] {
  const goes = new Set(looks.flatMap(({ found }) => found.goes));
  const stay = new Set(looks.flatMap(({ found }) => found.promoted).filter((id) => !goes.has(id)));
  return [...stay].map(
    (id) =>
      `Stays: ${id} in the global store, a copy that you promoted. It does not hold the name.`,
  );
}

/** The notes that lose only the id of who saved them. */
function teamNotes(found: PersonFound): number {
  const changed = changing(found);
  const recorded = new Set(found.recorded);
  const notes = [...(changed.get('memories') ?? []), ...(changed.get('dormant_memories') ?? [])];
  return notes.filter((id) => !recorded.has(id)).length;
}

function idLines(looks: readonly FolderLook[], { ids }: PersonQuery): string[] {
  if (ids.length === 0) return [];
  const who = ids.join(', ');
  const team = sum(looks, ({ found }) => teamNotes(found));
  const personal = sum(looks, ({ found }) => found.personalOwn);
  const keys = sum(looks, ({ found }) => found.keys);
  const lines = [
    ...count(team, (n) => `${plural(n, 'team note')}: stay, without the id`),
    ...count(keys, (n) => `${plural(n, 'key')} of ${who}: ${n === 1 ? 'stops' : 'stop'}`),
    ...count(
      personal,
      (n) => `${plural(n, 'personal note')}: stay. Only ${who} can\n    delete them.`,
    ),
  ];
  return lines.length > 0 ? ['', `Saved by ${who}`, ...lines.map(indent)] : [];
}

function hintLines(
  looks: readonly FolderLook[],
  { names }: PersonQuery,
  shown: readonly { id: string }[],
): string[] {
  const more = sum(looks, ({ found }) => found.oneWord);
  const words = loneWords(names);
  const said = words.map((word) => `"${word}"`).join(' or ');
  const add = words.map((word) => `--also ${shellWord(word)}`).join(' or ');
  const last = shown.at(-1);
  const lines = [
    ...count(
      more,
      (n) => `? ${plural(n, 'more place')} ${n === 1 ? 'says' : 'say'} only ${said}: add ${add}`,
    ),
    ...(last ? [`? A wrong note in the list: add --keep ${last.id}`] : []),
  ];
  return lines.length > 0 ? ['', ...lines] : [];
}

// One word as a shell reads it: a name in the quotes of the screens, or single quotes where a sign
// has a meaning in a shell.
function shellWord(text: string): string {
  if (/^[\w:.@-]+$/.test(text)) return text;
  return /["$`\\!]/.test(text) ? `'${text.replaceAll("'", `'\\''`)}'` : `"${text}"`;
}

/** The command as it was asked, so a person who copies it deletes what the list showed. */
function commandOf({ names: [person = '', ...also], ids, keep = [] }: PersonQuery): string {
  const flags = [...also, ...ids].map((text) => ` --also ${shellWord(text)}`);
  const kept = keep.map((id) => ` --keep ${shellWord(id)}`);
  return `--person ${shellWord(person)}${[...flags, ...kept].join('')}`;
}

/** `query` is unset for the undo. */
export function refusalText(query: PersonQuery | undefined, variable: string | undefined): string {
  const [verb, form] = query ? ['delete', commandOf(query)] : ['undo a delete', '--undo'];
  const lines = [
    '',
    `! Only a person can ${verb}. Open a terminal and type:`,
    `  hippo forget ${form}`,
    ...(query === undefined ? [] : ['  Close this session first: it saves the name again.']),
    variable === undefined
      ? '  This command has no terminal to ask in.'
      : `  ${variable} is set here, as in an agent session. Are you a person? Open a terminal without it.`,
  ];
  return lines.join('\n');
}

const dayOf = (at: Date): string =>
  at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
const UNDO_DAYS = 7;

export interface DoneOptions {
  readonly undoFolder: string | undefined;
  readonly ids: readonly string[];
  /** How many store folders the run has. */
  readonly of: number;
  readonly unread: readonly UnreadFolder[];
  /** When the first undo file of the run was written: that one goes first. */
  readonly since: Date;
}

export function doneText(done: readonly FolderDone[], opts: DoneOptions): string {
  const { ids, of, unread } = opts;
  const notes = (one: FolderDone) => new Set(one.removed?.removedIds).size;
  const global = sum(
    done.filter(({ look }) => look.folder.isGlobal),
    notes,
  );
  const all = sum(done, notes);
  const both = global > 0 && all > global ? ', here and in the global store' : '';
  const records = sum(done, ({ removed }) =>
    sum(Object.entries(removed?.changed ?? {}), ([table, n]) => (isNote(table) ? 0 : n)),
  );
  const gone = done.flatMap(({ filesGone }) => filesGone).filter((file) => file !== RULE_PAGE);
  const copies = gone.filter(isBackup).length;
  const undos = gone.filter(isProjectUndo).length;
  const lines = [
    '',
    ...count(all, (n) => `✓ ${plural(n, 'note')} deleted${both}`),
    ...count(records, (n) => `✓ The name is out of ${plural(n, 'record')}`),
    ...count(
      sum(done, ({ look, removed }) => (removed ? teamNotes(look.found) : 0)),
      (n) =>
        ids.length > 0
          ? `✓ The id is out of ${plural(n, 'team note')}`
          : `✓ The name is out of ${plural(n, 'note')} that ${n === 1 ? 'stays' : 'stay'}`,
    ),
    ...count(copies, (n) => `✓ ${plural(n, 'older copy', 'older copies')} of the store deleted`),
    ...count(undos, (n) => `✓ ${plural(n, 'undo file')} of removed projects deleted`),
    ...count(gone.length - copies - undos, (n) => `✓ ${plural(n, 'old log or left file')} deleted`),
    ...(done.some(({ filesGone }) => filesGone.includes(RULE_PAGE))
      ? ['✓ The name is out of the rule page']
      : []),
    ...count(
      sum(done, ({ removed }) => removed?.keys ?? 0),
      (n) => `✓ ${plural(n, 'key')} of ${ids.join(', ')} stopped`,
    ),
    ...searchedAgain(done, opts),
  ];
  const finished = done.filter(({ state }) => state === 'done').length;
  if (finished < of) {
    lines.push('', `! Not finished. Done in ${finished} of ${of} folders.`);
    lines.push(
      ...done.flatMap(troubleOf),
      ...unread.map((one) => indent(unreadLine(one).slice(2))),
    );
    lines.push('  Run the same command again.');
  }
  return [...lines, ...undoLines(opts)].join('\n');
}

function undoLines({ undoFolder, since }: DoneOptions): string[] {
  if (undoFolder === undefined) return [];
  const until = new Date(since.getTime() + UNDO_DAYS * 24 * 60 * 60 * 1000);
  return ['', `Undo until ${dayOf(until)}:  hippo forget --undo`, `  undo files: ${undoFolder}`];
}

function searchedAgain(done: readonly FolderDone[], { of }: DoneOptions): string[] {
  const dirty = done.filter(({ removed }) => removed?.rewritten === false);
  if (dirty.length > 0) {
    const where = dirty.map(({ look }) => look.folder.name).join(', ');
    return [`! The store file still holds old bytes. The next sleep cleans it. (${where})`];
  }
  if (done.length < of || done.some(({ state }) => state !== 'done')) return [];
  return ['✓ Hippo searched again: 0 places left to clean'];
}

function troubleOf({ look, removed, files, state, why }: FolderDone): string[] {
  const { folder } = look;
  if (state === 'done') return [];
  if (state === 'unsearched') {
    return [`  ${folder.name}: the notes are deleted, but hippo could not search it again.`];
  }
  if (state === 'files') {
    return [`  ${folder.name}: the notes are deleted, but its text files are not cleaned yet.`];
  }
  if (state === 'left') {
    const n = removed?.left ? placesToClean({ found: removed.left, files, keeps: look.keeps }) : 0;
    return [`  ${folder.name}: ${plural(n, 'place')} could not be cleaned yet.`];
  }
  const projects = folder.isGlobal ? ', and no project is changed' : '';
  if (state === 'failed') {
    return [`  ${folder.name}: nothing is changed there${projects}. The error: ${why}`];
  }
  return [`  ${folder.name} is busy: nothing is changed there${projects}.`];
}

/** A store folder and what a search of it found last. */
interface SearchedFolder extends Pick<FolderLook, 'folder' | 'files'> {
  readonly found: PersonFound;
}

/** Each place that can still hold the name, so that nobody takes the delete for more than it is. */
export function notCleanedText(
  looks: readonly SearchedFolder[],
  { gone, kept }: { readonly gone: readonly string[]; readonly kept: number },
): string {
  const columns = new Map<string, number>();
  for (const { table, column, action } of looks.flatMap(({ found }) => found.hits)) {
    if (action !== 'stays') continue;
    const place = table === 'audit_log' ? table : `${table}.${column}`;
    columns.set(place, (columns.get(place) ?? 0) + 1);
  }
  const log = columns.delete('audit_log');
  const personal = sum(looks, ({ found }) => found.personal);
  const files = looks.flatMap(({ folder, files }) =>
    files
      .filter(({ file, fate }) => fate === 'unread' || !isBackup(file))
      .map(({ file, fate }) => ({ folder, file, fate })),
  );
  const lines = [
    ...looks
      .filter(({ folder }) => folder.inGit)
      .map(
        ({ folder }) =>
          `Git history of ${folder.name} (it shares .hippo),\n    and copies of that repo on other computers`,
      ),
    ...count(personal, (n) => `${plural(n, 'personal note')} of other people`),
    ...count(kept, (n) => `${plural(n, 'note')} that you kept with --keep`),
    ...(log ? ['The log of who did what'] : []),
    ...[...columns].map(
      ([place, n]) => `Folder names, project names and ids in ${place}: ${plural(n, 'row')}`,
    ),
    ...files.map(({ folder, file, fate }) =>
      fate === 'unread' ? unreadFile(folder, file) : `${folder.name}: the file ${file}`,
    ),
    ...gone.map((name) => `${name}: hippo has no store there now, so it was not searched`),
    'Session files and own notes of Claude Code, Codex\n    and other agents',
    'Backups and exports that you made, and your shell history',
    'Folders where hippo was never set up',
  ];
  return ['', '! Hippo did not clean these:', ...lines.map(indent), ...sharedCopies(looks)].join(
    '\n',
  );
}

function sharedCopies(looks: readonly Pick<FolderLook, 'folder' | 'files'>[]): string[] {
  const held = looks.flatMap(({ folder, files }) =>
    files
      .filter(({ file, fate }) => isBackup(file) && fate === 'named')
      .map(({ file }) => path.join(folder.root, file)),
  );
  if (held.length === 0) return [];
  const what = plural(held.length, 'older copy', 'older copies');
  return [
    '',
    `! ${what} of the store ${held.length === 1 ? 'holds' : 'hold'} 2 or more companies.`,
    '  Hippo does not delete it. It is here:',
    ...held.map(indent),
  ];
}

export function undoQuestionText({ folder, names }: PersonRun): string {
  // The folder is named by the time in UTC.
  const [date, time = ''] = folder.split(/[\\/]/).at(-1)!.split('T');
  const day = dayOf(new Date(`${date}T${time.replaceAll('-', ':')}Z`));
  return `This brings back what you deleted on ${day}: ${names.join(', ')}.`;
}

/** Keys that the delete stopped and the undo made to work again. */
const keysBack = ({ changes, result }: FolderUndone): number =>
  -(result?.missed.api_keys ?? 0) +
  changes.filter(
    (change) =>
      change.table === 'api_keys' &&
      'after' in change &&
      change.before.revoked_at === null &&
      change.after.revoked_at !== null,
  ).length;

function filesNotBack(done: readonly FolderUndone[]): string[] {
  const files = done.flatMap(({ filesGone }) => filesGone);
  const copies = files.filter(isBackup).length;
  const page = files.includes(RULE_PAGE);
  return [
    ...count(copies, (n) => `  Not back: ${plural(n, 'older copy', 'older copies')} of the store.`),
    ...(page ? ['  Not back: the name in the rule page.'] : []),
    ...(files.some(isProjectUndo) ? ['  Not back: the undo of removed projects.'] : []),
  ];
}

function barredLine(done: readonly FolderUndone[]): string[] {
  const ids = [...new Set(done.flatMap(({ result }) => result?.barred ?? []))];
  const stays = (n: number) => (n === 1 ? 'stays out' : 'stay out');
  const notes = count(
    ids.length,
    (n) => `! ${plural(n, 'memory', 'memories')} ${stays(n)}: ${ids.join(', ')}`,
  );
  const rows = countsByTable(done, 'barredRecords').map(
    ([table, n]) => `! ${recordWords(table, n)} ${stays(n)}.`,
  );
  if (!notes.length && !rows.length) return [];
  return ['Someone forgot or rejected a text after the delete.', ...notes, ...rows];
}

/** A delete writes what is left of a joined note as a new one; the undo keeps it if it changed. */
function stayedLine(done: readonly FolderUndone[]): string[] {
  const ids = done.flatMap(({ result }) => result?.stayed ?? []);
  return count(ids.length, (n) =>
    n === 1
      ? `  1 note changed after the delete, so it stays beside its old form: ${ids[0]}`
      : `  ${n} notes changed after the delete, so they stay beside their old forms: ${ids.join(', ')}`,
  );
}

function countsByTable(done: readonly FolderUndone[], key: 'missed' | 'barredRecords') {
  const counts = new Map<string, number>();
  for (const [table, n] of done.flatMap(({ result }) => Object.entries(result?.[key] ?? {}))) {
    counts.set(table, (counts.get(table) ?? 0) + n);
  }
  return [...counts];
}

export function undoneText(undone: readonly FolderUndone[]): string {
  const done = undone.filter(({ state }) => state === 'done');
  const lost = [...new Set(done.flatMap(({ result }) => result?.lostColumns ?? []))];
  const out = countsByTable(done, 'missed')
    .map(([table, n]) => recordWords(table, n))
    .join(', ');
  const lines = [
    '',
    ...count(
      sum(done, ({ result }) => result?.notes ?? 0),
      (n) => `✓ ${plural(n, 'note')} ${n === 1 ? 'is' : 'are'} back.`,
    ),
    ...count(
      sum(done, ({ result }) => result?.records ?? 0),
      (n) => `✓ The name is back in ${plural(n, 'record')}.`,
    ),
    ...count(
      sum(done, ({ result }) => result?.owners ?? 0),
      (n) => `✓ The id is back on ${plural(n, 'team note')}.`,
    ),
    '  Notes that you saved after the delete stay.',
    ...stayedLine(done),
    ...barredLine(done),
    ...count(
      sum(done, keysBack),
      (n) => `  ${plural(n, 'key')} that the delete stopped ${n === 1 ? 'works' : 'work'} again.`,
    ),
    ...(out
      ? [
          `! Did not come back: ${out}. They changed after the delete, or what they belong to is closed or gone.`,
        ]
      : []),
    ...(lost.length > 0
      ? [`  Not back: ${lost.join(', ')}, which this hippo does not keep any more.`]
      : []),
    ...filesNotBack(done),
  ];
  if (done.length === undone.length) return [...lines, 'The undo files are deleted.'].join('\n');
  lines.push('', `! Not finished. Done in ${done.length} of ${undone.length} folders.`);
  for (const { name, state, why } of undone) {
    if (state === 'busy') lines.push(`  ${name} is busy: nothing is changed there.`);
    if (state === 'failed') {
      lines.push(`  ${name}: nothing is changed there. The error: ${why}`);
    }
    if (state === 'gone') {
      lines.push(`  ${name} has no hippo store now. Its undo file stays for 7 days.`);
    }
  }
  return [...lines, '  Run the same command again.'].join('\n');
}
