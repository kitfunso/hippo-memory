// The suite's check of the memory files a pull brings, for a store that keeps them in a folder.
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { createMemory, Layer, type MemoryEntry } from '../../base/memory/entry.js';
import { serializeEntry } from '../../base/memory/markdown.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../base/memory/strength.js';
import type { StoreHome } from '../../base/ports/store/folder-files.js';
import type { HippoStore } from '../../base/ports/store-index.js';
import type { ConformanceRunner } from '../store-conformance.js';

const TENANT = 'conf-pulled';
const DELETED = 'never restart the payment queue during office hours';
const DELETED_EVERYWHERE = 'always drain the search workers before an upgrade';
const REFUSED = 'deploy the billing service on friday evening';
const REMOVED = [
  ['forgotten, a note of this project', DELETED],
  ['forgotten, a note of every project', DELETED_EVERYWHERE],
  ['rejected value', REFUSED],
] as const;
// The guard holds a rejected text in any capitals; its marks, like a delete's, hold the words in any text.
const WORDINGS: ReadonlyArray<readonly [string, (text: string) => string]> = [
  ['same text', (text) => text],
  ['leading label', (text) => `No: ${text}, because it broke a deploy`],
  ['other capitals and a full stop', (text) => `${text.toUpperCase()}.`],
  ['list item under a heading', (text) => `## Team rules\n\n- ${text}`],
  ['inside a longer note', (text) => `We looked at the outage. ${text}. The rest is in the wiki.`],
];
const LAYERS = [Layer.Buffer, Layer.Episodic, Layer.Semantic];

const memory = (text: string, layer = Layer.Episodic): MemoryEntry => {
  const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: TENANT, layer };
  return createMemory(text, options, new Date());
};

/** Writes the file a pull would bring; returns its name under the store folder. */
function bring(folder: string, entry: MemoryEntry): string {
  mkdirSync(path.join(folder, entry.layer), { recursive: true });
  writeFileSync(path.join(folder, entry.layer, `${entry.id}.md`), serializeEntry(entry));
  return `${entry.layer}/${entry.id}.md`;
}

/** The calls of a store that reads in pulled files, with one row so it counts as in use;
 * undefined on a store that does not. */
async function pulledInto(store: HippoStore) {
  const files = store.folderFiles;
  const remove = store.entryWrites.remove?.bind(store.entryWrites);
  if (!files?.unread || !files.importNew || !remove) return undefined;
  const actor = 'conformance';
  const add = async (entry: MemoryEntry) => {
    await store.entryWrites.writeEntry({ entry, actor });
    return entry;
  };
  const forget = (id: string) =>
    remove({ tenantId: TENANT, actor, ownScope: null, id, role: 'admin', named: true });
  await add(memory('the release notes live beside the changelog'));
  const home = await files.home();
  return {
    home,
    folder: home.folder,
    add,
    forget,
    unread: files.unread.bind(files),
    importNew: files.importNew.bind(files),
  };
}

/** A file of a pull; an undefined `originProject` means that the file names none. */
interface PulledFile {
  readonly label: string;
  readonly text: string;
  readonly originProject: string | null | undefined;
}

/** Every project name that a pulled file can give a store of this project. */
const fileProjects = ({ project }: StoreHome): ReadonlyArray<string | null | undefined> => [
  undefined,
  project.name,
  ...(project.aliases ?? []),
  'github.com/ana/shop',
  '',
  null,
];

const namedAs = (project: string | null | undefined): string =>
  `file project ${JSON.stringify(project) ?? 'not given'}`;

const removedSaidAgain = (home: StoreHome): PulledFile[] =>
  REMOVED.flatMap(([removed, text]) =>
    fileProjects(home).flatMap((originProject) =>
      WORDINGS.map(([wording, say]) => ({
        label: `${removed}; ${namedAs(originProject)}; ${wording}`,
        text: say(text),
        originProject,
      })),
    ),
  );

const harmlessTexts = (home: StoreHome): PulledFile[] =>
  fileProjects(home).map((originProject, i) => ({
    label: namedAs(originProject),
    text: `the nightly export number ${i} writes to the shared bucket`,
    originProject,
  }));

function bringAll(folder: string, files: readonly PulledFile[]) {
  return files.map((file, i) => {
    const said = memory(file.text, LAYERS[i % LAYERS.length]);
    const entry = { ...said, originProject: file.originProject };
    return { ...file, id: entry.id, name: bring(folder, entry) };
  });
}

type Pulled = NonNullable<Awaited<ReturnType<typeof pulledInto>>>;

async function removeHere(store: HippoStore, { home, add, forget }: Pulled): Promise<void> {
  const deleted = [
    [DELETED, home.project.name],
    [DELETED_EVERYWHERE, ''],
  ];
  for (const [text, originProject] of deleted) {
    const gone = await add({ ...memory(text), originProject });
    await forget(gone.id);
  }
  const by = { tenantId: TENANT, actor: 'conformance', ownScope: null };
  await store.rejections?.apply({ ...by, reason: 'wrong', value: REFUSED });
}

async function checkRemovedStaysOut(
  store: HippoStore,
  expect: ConformanceRunner['expect'],
): Promise<void> {
  const pulled = await pulledInto(store);
  if (!pulled) return;
  await removeHere(store, pulled);
  const { home, folder, importNew } = pulled;
  const removed = bringAll(folder, removedSaidAgain(home));
  const harmless = bringAll(folder, harmlessTexts(home));
  const brought = [...removed, ...harmless];
  const names = brought.map(({ name }) => name);
  await importNew(names, { said: 'elsewhere' });
  const ids = brought.map(({ id }) => id);
  const rows = await store.entriesByIds(ids, TENANT);
  const held = new Map(rows.map((row) => [row.id, row.originProject]));
  const came = removed.filter(({ id }) => held.has(id));
  expect(came.map(({ label }) => label).join('\n')).toBe('');
  const line = (label: string, project: string | null | undefined) =>
    `${label}; stored ${JSON.stringify(project)}`;
  const unnamed = home.shared ? null : home.project.name;
  const wanted = harmless.map(({ label, originProject: own }) =>
    line(label, own === undefined ? unnamed : own),
  );
  const got = harmless.map(({ label, id }) => line(label, held.get(id)));
  expect(got.join('\n')).toBe(wanted.join('\n'));
  expect(await importNew([removed[0].name])).toBe(1);
}

/** `withStore` opens a fresh, empty store and closes it after the check. */
export function pulledFileChecks(
  { describe, it, expect }: ConformanceRunner,
  withStore: (run: (store: HippoStore) => Promise<void>) => Promise<void>,
): void {
  describe('store conformance: pulled memory files', () => {
    it('names as unread a file with no row, and not one it holds or removed', () =>
      withStore(async (store) => {
        const pulled = await pulledInto(store);
        if (!pulled) return;
        const removed = await pulled.add(memory('the old export job runs at noon'));
        await pulled.forget(removed.id);
        bring(pulled.folder, removed);
        const name = bring(pulled.folder, memory('the new export job runs at night'));
        mkdirSync(path.join(pulled.folder, 'buffer'), { recursive: true });
        writeFileSync(path.join(pulled.folder, 'buffer', 'active-task.md'), 'the task in hand');
        expect((await pulled.unread()).join()).toBe(name);
        expect(await pulled.importNew([name])).toBe(1);
        expect((await pulled.unread()).join()).toBe('');
      }));

    it('keeps out deleted and rejected words said elsewhere, and reads deleted ones on request', () =>
      withStore((store) => checkRemovedStaysOut(store, expect)));
  });
}
