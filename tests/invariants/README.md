# Invariants

`catalogue.json` is the list of rules the code must keep, one row each, and what proves each rule. A rule that no test proves stays on the list as `open`. This is how the plan's track 4 reads: each found invariant is proved to a bound or broken, and a sample stays open.

Run `npm run build`, then `npm run invariants`. It prints, for each source, how many rows the lister found, how many are in scope, how many lack a catalogue row, and how many catalogue rows have each status. `--json` prints the same counts as JSON. `--check` matches a row to a listed row by source and key together. It exits 1 when a listed row in scope has no catalogue row, when a catalogue row names a key its source does not list, when two rows share a source and key, when a row has a key but its source has no lister, or when a row of a source with a lister has no key. CI runs `--check` in the checks job.

## Sources and listers

Each lister is a file in `scripts/invariants/`. Run it alone (`node scripts/invariants/sort.mjs`) to print its stable keys, one per line.

| source    | lister        | what it lists                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | key                                                                |
| --------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `schema`  | `schema.mjs`  | Every NOT NULL, PRIMARY KEY, UNIQUE, FOREIGN KEY and CHECK of a store that `initStore` builds in a temp folder. It reads `pragma_table_xinfo`, `pragma_index_list`, `pragma_index_xinfo` and `pragma_foreign_key_list`. SQLite has no pragma for CHECK, so `check-expressions.mjs` reads those from `sqlite_master.sql` with a scanner that skips strings, quoted names and comments, and `sql-text.mjs` collapses whitespace only outside quoted text. The statement says only what the schema guarantees: a PRIMARY KEY or UNIQUE key that can hold NULL is "at most one row for each key that has no NULL part", a foreign key needs a parent "when its columns are not NULL", and a CHECK "is never false", since a CHECK passes on NULL. | `schema:<table>:<kind>:<columns, index or hash of the CHECK text>` |
| `trigger` | `trigger.mjs` | Every trigger in `sqlite_master` of the same store. The statement holds the whole body, so each RAISE of a `SELECT CASE` keeps its predicate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `trigger:<name>`                                                   |
| `sort`    | `sort.mjs`    | Every `sort` and `toSorted` call in `src`, found with the TypeScript syntax tree.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `sort:<file>:<enclosing functions>#<n>`                            |
| `type`    | `type.mjs`    | Every `assert*` function and every brand type in `src`: an intersection with a brand member, or a `unique symbol` declaration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `type:assert:<file>:<name>` and `type:brand:<file>:<name>`         |
| `doc`     | `doc.mjs`     | Every sentence with "always" or "never" in `docs/**/*.md`, outside code fences.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `doc:<file>:<hash of the sentence>`                                |

The other four sources (`crosslayer`, `transition`, `boundary`, `defect`) have no lister yet. Their rows come from an audit and have no `key`.

`scripts/invariants/scope.mjs` says which listed rows `--check` needs: the `schema` and `trigger` rows, which are global, and every row whose file is under `src/store/` or `src/entry/`. `doc` rows and the rest of `src` are listed and counted, and they join the scope when a later slice widens it.

## A row

`id` is `I-NNNN`. `key` is the lister's key; a row from a source with a lister must carry one. `statement` is one sentence that can be false. `source` is one of the nine sources. `where` is `file:line`; schema and trigger rows name the table in the migrated store (`hippo.db:<table>`), because several migrations can build one table. The rest depends on `status`.

| status    | meaning                                                                                               | extra fields                                                            |
| --------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `proved`  | A test proves the statement for every input. The input space is finite and the test visits all of it. | `runsOn`, `bound`, `boundWhy`, `initial`, `observes`, `covers`, `proof` |
| `bounded` | A test proves the statement inside a stated bound. Beyond the bound it is open.                       | the same as `proved`                                                    |
| `open`    | No test proves it.                                                                                    | `why`: `sampled`, `no model` or `not linked`; `proof` is optional       |
| `broken`  | A test fails on a replayable case. The fix is its own pull request, after a diagnosis.                | `proof`                                                                 |

For `proved` and `bounded`: `runsOn` is `the code` or `a model`. `bound` names the inputs and schedules checked. `boundWhy` says why the bound stops there. `initial` names the start states. `observes` names the result the statement is about. `covers` says what runs inside the bound. `proof` is `<test file> > <suite> > <test title>`, the full name Vitest prints for the test. `catalogue-proofs.process.test.ts` runs `vitest list --json` on the proof files and fails unless Vitest collects a test with exactly that name and does not skip it. A model proof counts only when its test runs the code over the whole bound from the same start states and checks the same result. A sampled check stays `open`.

Mark a row `proved` only when the test visits the whole input space. A comparator over text keys always has more values than a grid holds, so those rows are `bounded`.

## Add a row

1. Write the rule's test first, or leave the row `open`.
2. Run `npm run build`, then `npm run invariants -- --add`. It appends a row for each listed row in scope that the catalogue lacks, as `open` with `why` set to `not linked`, and a statement taken from the lister's text.
3. Edit the new rows: write a statement that can be false, and set the status and its fields.
4. For a rule no lister covers (`crosslayer`, `transition`, `boundary`, `defect`), copy a row of the same shape, give it the next `I-NNNN` and leave `key` out.
5. Run `npx vitest run tests/invariants` and `npm run invariants -- --check`.

## A comparator proof

`tests/invariants/sort-total-order.test.ts` checks each comparator in the pilot area on a grid of three values per key: each row against itself, every pair and triple, and every ordered selection of up to six rows (1,956 inputs). The test title is the row's key.

The test does not name the comparator it checks. It takes the argument of the sort call from the sort lister, asserts that the argument is the text it expects, and compiles that text from the source file with `tests/_helpers/source-function.ts`. The lister also names each identifier the argument uses that an enclosing function declares (`local`); the helper refuses such a call site, since a module-level function of the same name would be the wrong one. A swapped comparator at the call site fails the test, and no module exports a function for a test. `tests/_helpers/total-order.ts` holds the check: a row compares 0 with itself, two different rows never compare equal, swapping the arguments flips the sign, and no three rows form a cycle.

`byBytes` compares two different lone surrogates as equal. A store turns a lone surrogate into U+FFFD when it writes a row, so no row read from a store holds one; the same test file pins both facts, and the rows state the grid holds well-formed text.

## Schema and trigger proofs

Each schema and trigger row runs on two stores: one that `initStore` made on an empty folder, and one that holds only the frozen v1 schema in `tests/_helpers/schema-stores.ts` and that `initStore` then migrated. Both stores must list the key with the same text. Each case runs in a transaction that is rolled back, and `tests/_helpers/schema-fill.ts` writes the parent rows a case needs.

`tests/invariants/schema-constraints.test.ts` has one test for each schema row, titled with its key. Each write must return the exact error of the first constraint it breaks, or no error.

- A NOT NULL row writes NULL and a value by insert and by update.
- A key row writes a second row whose key equals the first or differs in one part.
- A CHECK row writes each value of a pool built from the CHECK's own literals. It reads the value of every CHECK of the table from a temp table, so it knows which message each write must return: NOT NULL first, then the CHECKs in the order the table states them. The table's triggers are dropped inside the rolled-back transaction, because a trigger that refuses the same row first would hide a missing CHECK. At least one write must fail with this CHECK's own message.
- A foreign key row first checks that the store's delete action is the one the row's `statement` names. It then runs every sequence of one or two child and parent steps, with the child's triggers in place, and reads `PRAGMA foreign_key_check` after each. An accepted child write must move exactly one reference to the new parent.

The second suite in the file shows that each check fails on a connection that lacks the constraint, has foreign keys off or has `ignore_check_constraints` on.

A foreign key holds only on a connection with foreign keys on. `node:sqlite` turns them on for every connection unless the code passes `enableForeignKeyConstraints: false`. `tests/_helpers/connection-census.ts` pins each `new DatabaseSync(` in `src` and fails on any text in `src` that turns a constraint off, in the `=` form and in the call form. `tests/invariants/schema-connections.test.ts` owns these source checks, tests the scanner on each form, and reads `foreign_keys` on the connections that write. A new connection site fails the census until it is added there.

`tests/invariants/schema-triggers.test.ts` runs each trigger over every case of a finite list in `tests/_helpers/trigger-*.ts`, each case in a savepoint. A guard model pins the text of each message it expects. Each write the model refuses must fail with that text, each write it allows must succeed and read back, and a write that a foreign key or NOT NULL refuses gets that message. The test fails unless the messages hit equal every `RAISE` text in the live trigger. A trigger that writes derived rows must leave the rows the model expects. The trigram model asks FTS5 for every row a `MATCH` returns and compares the set with the live rows whose text holds the probe; SQLite 3.54 ignores `rowid = ?` beside `MATCH` in a count, so the test never relies on it. Sampled runs on top of the finite list count only as a sample.

## A broken row

Write a test in this shape with `it.fails`, so CI stays green while the defect stands, with the replayable case as `steps`, and name it in `proof`:

```ts
it.fails('keeps <the invariant, in words>', async () => {
  const { root } = makeStore('invariant-case');
  const steps = /* the replayable case */ [];
  for (const step of steps) await apply(root, step);
  expect(await observe(root)).toEqual(/* what the invariant says */);
});
```

Do not fix the product code in the same change. Diagnose first, then open the fix as its own pull request. That pull request changes `it.fails` to `it` and the row to `proved` or `bounded`. `byCreatedThenId` in `sleep-scans.ts` is the first broken row: it returns 1 when a row is compared with itself.
