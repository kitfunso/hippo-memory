// The text files of one store folder that can name a person: the look at them, and the clean-up.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PersonFileStore } from '../../base/ports/store/person.js';
import { cutNames, MARK, namePatterns, tester, without } from '../../base/records/person-name.js';
import {
  isJsonObject,
  isJsonString,
  textsIn,
  tryParseJson,
  type JsonValue,
} from '../../base/util/json.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import { removeFile } from '../../host/atomic-write.js';
import { latest, type RuleBook } from '../../domain/rule-page/book.js';
import {
  isRulePageFile,
  LOCK_WAIT_MS,
  oldPagePath,
  readOldPage,
  readRuleBook,
  rulePagesPath,
  takeRulePageLock,
  writeOldPage,
  writeRuleBook,
} from '../rule-page-file.js';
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

type Rows = NonNullable<ReturnType<PersonFileStore['rows']>>;

const NOTE_FOLDERS: ReadonlySet<string> = new Set(['buffer', 'episodic', 'semantic', 'trace']);
const SESSION_FILE = /^buffer\/(?:active-task|recent-session)(?:\.(.+))?\.md$/;
// The live database is searched row by row, and the undo files hold the name on purpose.
const NOT_TEXT = /\.(?:db|db-wal|db-shm|db-journal|lock)$/;
const UNSEARCHED: ReadonlySet<string> = new Set(['undo', '.git']);
const DELETED = [
  /^logs\/[^/]+\.log$/,
  /^embeddings\.json\.imported-[^/]*$/,
  /^workspaces\.json\.corrupt-[^/]*$/,
];
const SET_ASIDE = new RegExp(`^${SPOOL_DIR}/[^/]+\\.(?:bad|tmp)$`);
const BACKUP = /^backups\/[^/]+\.db$/;

// A note's project is a folder path, which stays like every folder name; `auto` holds hippo's words.
const PAGE_STAYS: ReadonlySet<string> = new Set(['project', 'joinedTo', 'auto']);

/** `page` with `change` made to each string that the clean-up may change. */
function mapPage<T>(page: T, change: (text: string) => string): T {
  const map = (key: string, value: JsonValue) =>
    isJsonString(value) && !PAGE_STAYS.has(key) ? change(value) : value;
  // SAFETY: only strings change, and a date holds no name, so the form holds.
  return JSON.parse(JSON.stringify(page), map) as T;
}

/** The rule page is work only for a text that the clean-up cuts, or it would be work for ever. */
function pageFate(text: string, named: (text: string) => boolean): PersonFile['fate'] {
  let cut = false;
  mapPage(tryParseJson(text) ?? null, (said) => {
    cut ||= named(said);
    return said;
  });
  return cut ? 'rewrite' : 'named';
}

/** The fate of a spooled chat summary: the import saves a waiting one, and what the import set aside
 * goes. The body says whose it is, and a cut-off one is ours only in a store of one company. */
function spoolFate(file: string, text: string, rows: Rows | null, tenantId: string) {
  const body = tryParseJson(text);
  const whose = isJsonObject(body) ? body.tenantId : undefined;
  if (isJsonString(whose) && whose !== tenantId) return null;
  if (!SET_ASIDE.test(file)) return 'named';
  return isJsonString(whose) || (rows?.alone ?? true) ? 'delete' : 'named';
}

/** The fate of a text file that names the person; null for a file of another company or of a
 * personal note, which is counted with its row and never listed. */
function fateOf(file: string, rows: Rows | null, tenantId: string): PersonFile['fate'] | null {
  if (DELETED.some((pattern) => pattern.test(file))) return 'delete';
  // With no database nothing writes a file again, and a note's file is then its only copy.
  if (!rows) return 'named';
  const session = SESSION_FILE.exec(file);
  if (session) return (session[1] ?? DEFAULT_TENANT_ID) === tenantId ? 'rewrite' : null;
  const [folder, name, deeper] = file.split('/');
  if (NOTE_FOLDERS.has(folder!) && name?.endsWith('.md') && deeper === undefined) {
    const id = name.slice(0, -'.md'.length);
    if (rows.personal.has(id)) return null;
    if (rows.mine.has(id)) return 'rewrite';
    return rows.others.has(id) ? null : 'delete';
  }
  if (folder === 'conflicts' || file === 'index.json') return 'rewrite';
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
        if (holds) found.push({ file, fate: alone && (rows?.alone ?? true) ? 'delete' : 'named' });
      } else if (!NOT_TEXT.test(file)) {
        const text = fs.readFileSync(full, 'utf8');
        if (!textsIn(text).some(named)) continue;
        const fate = isRulePageFile(file)
          ? pageFate(text, named)
          : file.startsWith(`${SPOOL_DIR}/`)
            ? spoolFate(file, text, rows, tenantId)
            : fateOf(file, rows, tenantId);
        if (fate) found.push({ file, fate });
      }
    } catch (err) {
      if (errorCode(err) === 'ENOENT') continue;
      const hide = without(names);
      log.warn(hide(`could not search ${full}: ${errorMessage(err)}`), errorFields(err, hide));
      found.push({ file, fate: 'unread' });
    }
  }
  return found;
}

/** What the clean-up writes: each rule page without the names. The new pages also get the read time
 * of the old one, so no later build reads a message that the older hippo read. */
function pageWrites(folder: string, cut: (text: string) => string): (() => void)[] {
  const old = readOldPage(folder);
  const file = readRuleBook(folder);
  const writes: (() => void)[] = [];
  if (file.kind !== 'unreadable') {
    const book = file.kind === 'book' ? file.book : null;
    let next: RuleBook | null = book && mapPage(book, cut);
    const readTo = latest([next?.readTo, old?.readTo]);
    if (readTo !== (next?.readTo ?? null)) {
      next = { ...(next ?? { version: 2, pages: {}, nextLine: 1, builtAt: null }), readTo };
    }
    if (next && JSON.stringify(next) !== JSON.stringify(book)) {
      const changed = next;
      writes.push(() => writeRuleBook(folder, changed));
    }
  }
  const clean = old && mapPage(old, cut);
  if (clean && JSON.stringify(clean) !== JSON.stringify(old)) {
    writes.push(() => writeOldPage(folder, clean));
  }
  return writes;
}

/** A rule page has no row behind it, so the name is cut from the file itself, under its lock. */
function cleanRulePages(folder: string, names: readonly string[]): void {
  const cut = (text: string): string => cutNames(text, names, MARK);
  if (pageWrites(folder, cut).length === 0) return;
  const lock = takeRulePageLock(folder, LOCK_WAIT_MS).take;
  if (lock.kind !== 'taken') {
    const pages = `${rulePagesPath(folder)} and ${oldPagePath(folder)}`;
    log.warn(without(names)(`another command holds the lock, so hippo did not change ${pages}`));
    return;
  }
  try {
    // Read again, as another command could have written before the lock was taken.
    for (const write of pageWrites(folder, cut)) write();
  } finally {
    lock.lock.release();
  }
}

/** One step that fails leaves its file, and the look after the clean-up names it. */
function attempt(names: readonly string[], what: string, step: () => void): void {
  try {
    step();
  } catch (err) {
    const hide = without(names);
    log.warn(hide(`could not clean ${what}: ${errorMessage(err)}`), errorFields(err, hide));
  }
}

/** Cleans the text files of one store folder, after its database changed; safe to run again. */
export function cleanPersonFiles(query: PersonFilesQuery): PersonFilesCleaned {
  const { folder, names, store } = query;
  const before = findPersonFiles(query);
  attempt(names, `the mirrors of ${folder}`, () => store.rewrite());
  for (const { file, fate } of before) {
    if (fate === 'delete') attempt(names, file, () => removeFile(path.join(folder, file)));
  }
  // Not by fate: the read time of the old page moves also when that page does not name the person.
  attempt(names, 'the rule pages', () => cleanRulePages(folder, names));
  const left = findPersonFiles(query);
  const still = new Set(left.map(({ file }) => file));
  return { cleaned: before.filter(({ file }) => !still.has(file)), left };
}
