// The text files of one store folder that can name a person: the look at them, and the clean-up.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PersonFileStore } from '../../base/ports/store/person.js';
import { cutNames, namePatterns, tester } from '../../base/records/person-name.js';
import { isJsonString, textsIn, type JsonValue } from '../../base/util/json.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import { removeFile } from '../../host/atomic-write.js';
import { readRulePage, rulePagePath, takeRulePageLock, writeRulePage } from '../rule-page-file.js';
import { SPOOL_DIR } from '../spool-files.js';

export interface PersonFilesQuery {
  /** A store folder: a project's `.hippo` or the global one. */
  readonly folder: string;
  readonly tenantId: string;
  readonly names: readonly string[];
  readonly store: PersonFileStore;
}

/** A file that names the person: the clean-up deletes it, writes it again, or only names it. */
export interface PersonFile {
  /** Path under the store folder, with `/`. */
  readonly file: string;
  readonly fate: 'delete' | 'rewrite' | 'named' | 'unread';
}

export interface PersonFilesCleaned {
  readonly cleaned: readonly PersonFile[];
  /** What still names the person, or could not be read. */
  readonly left: readonly PersonFile[];
}

type Rows = ReturnType<PersonFileStore['rows']>;

const NOTE_FOLDERS: ReadonlySet<string> = new Set(['buffer', 'episodic', 'semantic', 'trace']);
const SESSION_FILE = /^buffer\/(?:active-task|recent-session)(?:\.(.+))?\.md$/;
// The live database is searched row by row, and the undo files hold the name on purpose.
const NOT_TEXT = /\.(?:db|db-wal|db-shm|db-journal|lock)$/;
const UNSEARCHED: ReadonlySet<string> = new Set(['undo', '.git']);
const DELETED = [
  /^logs\/[^/]+\.log$/,
  /^embeddings\.json\.imported-[^/]*$/,
  /^workspaces\.json\.corrupt-[^/]*$/,
  new RegExp(`^${SPOOL_DIR}/[^/]+\\.(?:bad|tmp)$`),
];
const BACKUP = /^backups\/[^/]+\.db$/;

/** The fate of a text file that names the person; null for another company's file. */
function fateOf(file: string, rows: Rows, tenantId: string): PersonFile['fate'] | null {
  if (DELETED.some((pattern) => pattern.test(file))) return 'delete';
  const session = SESSION_FILE.exec(file);
  if (session) return (session[1] ?? DEFAULT_TENANT_ID) === tenantId ? 'rewrite' : null;
  const [folder, name, deeper] = file.split('/');
  if (NOTE_FOLDERS.has(folder!) && name?.endsWith('.md') && deeper === undefined) {
    const id = name.slice(0, -'.md'.length);
    if (rows.mine.has(id)) return 'rewrite';
    return rows.others.has(id) ? null : 'delete';
  }
  if (folder === 'conflicts' || file === 'rule-page.json' || file === 'index.json') {
    return 'rewrite';
  }
  return 'named';
}

/** Every file under `folder`, as paths with `/`; a folder that cannot be listed is in `unread`. */
function filesUnder(folder: string, unread: PersonFile[], under = ''): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(folder, under), { withFileTypes: true });
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') unread.push({ file: under || '.', fate: 'unread' });
    return [];
  }
  return entries.flatMap((entry) => {
    const file = under ? `${under}/${entry.name}` : entry.name;
    if (entry.isFile()) return [file];
    const down = entry.isDirectory() && !UNSEARCHED.has(entry.name);
    return down ? filesUnder(folder, unread, file) : [];
  });
}

/** Counts and names the files of a store folder that hold the person's name; changes none. */
export function findPersonFiles({
  folder,
  tenantId,
  names,
  store,
}: PersonFilesQuery): PersonFile[] {
  const named = tester(namePatterns(names));
  const rows = store.rows();
  const found: PersonFile[] = [];
  for (const file of filesUnder(folder, found)) {
    const full = path.join(folder, file);
    try {
      if (BACKUP.test(file)) {
        const { holds, alone } = store.backup(full, names);
        if (holds) found.push({ file, fate: alone && rows.alone ? 'delete' : 'named' });
      } else if (!NOT_TEXT.test(file) && textsIn(fs.readFileSync(full, 'utf8')).some(named)) {
        const fate = fateOf(file, rows, tenantId);
        if (fate) found.push({ file, fate });
      }
    } catch (err) {
      if (errorCode(err) === 'ENOENT') continue;
      log.warn(`could not search ${full}: ${errorMessage(err)}`, errorFields(err));
      found.push({ file, fate: 'unread' });
    }
  }
  return found;
}

/** The rule page has no row behind it, so the name is cut from the page itself, under its lock. */
function cleanRulePage(folder: string, names: readonly string[]): void {
  const lock = takeRulePageLock(folder).take;
  if (lock.kind !== 'taken') {
    log.warn(`${rulePagePath(folder)} is locked by another command, so it keeps the name`);
    return;
  }
  try {
    const read = readRulePage(folder);
    if (read.kind !== 'page') return;
    // A note's project is a folder path, which stays like every folder name.
    const cut = (key: string, value: JsonValue) =>
      isJsonString(value) && key !== 'project' && key !== 'joinedTo'
        ? cutNames(value, names, '[removed]')
        : value;
    // SAFETY: only strings change, and a date holds no name, so the form holds.
    writeRulePage(folder, JSON.parse(JSON.stringify(read.page), cut) as typeof read.page);
  } finally {
    lock.lock.release();
  }
}

/** One step that fails leaves its file, and the look after the clean-up names it. */
function attempt(what: string, step: () => void): void {
  try {
    step();
  } catch (err) {
    log.warn(`could not clean ${what}: ${errorMessage(err)}`, errorFields(err));
  }
}

/** Cleans the text files of one store folder, after its database changed; safe to run again. */
export function cleanPersonFiles(query: PersonFilesQuery): PersonFilesCleaned {
  const { folder, names, store } = query;
  const before = findPersonFiles(query);
  attempt(`the mirrors of ${folder}`, () => store.rewrite());
  for (const { file, fate } of before) {
    if (file === 'rule-page.json') attempt(file, () => cleanRulePage(folder, names));
    if (fate === 'delete') attempt(file, () => removeFile(path.join(folder, file)));
  }
  const left = findPersonFiles(query);
  const still = new Set(left.map(({ file }) => file));
  return { cleaned: before.filter(({ file }) => !still.has(file)), left };
}
