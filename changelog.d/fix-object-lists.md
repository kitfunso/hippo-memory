### Fixed

- **`hippo inspect` finds a memory of the global store.** It said that the memory was not found. `hippo forget` and `hippo supersede` cannot change it from a project, and now say where to run them. While `hippo serve` runs, `forget` still says only that the memory was not found.
- **An object list says when it leaves rows out.** `decide list` and the seven other lists printed "Found 100 decisions" for a store that held more.
- **`hippo goal complete`, `suspend` and `resume` fail when no goal moved.** They printed ok for a mistyped id, so the goal stayed active. They also read `--tenant-id` now.
- **`hippo goal` asks for `hippo init` in a folder with no store.** `hippo goal list` and `hippo goal push` made a new `.hippo` folder there. Both now end with exit code 1.
- **`hippo eval --suite --json --save-baseline` prints valid JSON.** A text line came after the JSON on stdout, so no program could read it.
- **`hippo eval --suite --min-mrr` fails when the score is too low.** The value was not compared, and it also switched off the check against the baseline, so the gate always passed.
- **`hippo policy asof` lists one version of a policy.** When a planned version was itself replaced by an earlier one, two versions were listed as in force.
