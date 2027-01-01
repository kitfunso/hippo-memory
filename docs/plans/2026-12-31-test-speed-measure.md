# How the test speed job is measured

Written before the first edit. The start tree is the commit the job was cut from, tagged `copybase` on the job machine.

## Mark
- Planted bugs caught: the same before and after, for every file that is touched.
- The whole suite takes at most 75% of its median time.
- Every defect ledger row that names a touched test goes red again when its bug is put back.
- Lines have no mark. The number is printed.

## Time
- The suite is `npx vitest run` on a built tree, with a throwaway `HOME` and `HIPPO_HOME` and `HIPPO_SKIP_SCHEDULE=1`. The build is not timed.
- The machine is a 4 vCPU cloud VM with Node 22.24.
- Start commit, three runs back to back, before any edit: 282.4 s, 309.0 s, 334.8 s. Median 309.0 s.
- Each run was slower than the one before, and a fixed CPU job later varied between 2.2 s and 11.2 s. So the machine changes speed.
- The mark is therefore judged on three pairs run at the end: start tree, changed tree, start tree, and so on, each tree with its own vitest cache removed first (as on a fresh CI checkout).
- Mark met only if median(changed) / median(start) over those pairs is 0.75 or less. The ratios against 309.0 s and 282.4 s are printed too.
- A failing test that also fails on the start commit is listed, not counted against the change.

## Planted bugs
- For each touched test file, at least five bugs in the code it covers, written to a list before the file runs against them: source file, exact old text, new text.
- The file runs against each bug on the start tree and on the changed tree. A tree is rebuilt for a bug when the test runs `dist`.
- Every bug caught before must be caught after.
- A test is removed or joined only when another test catches the same planted bug, shown by name.

## Ledger
- `node scripts/defects/replay.mjs <ids>` for every proved row whose owner test was touched. Each must print `proved`.
