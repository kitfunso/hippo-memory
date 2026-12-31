# Job small-1: how the three marks are measured

Written before the first edit. "Start" is the tag `copybase`; "new" is the finished branch. All stores are throwaway folders under /tmp, with made-up company names (Alder, Birch).

## 1. A listing leaves a line in the audit log

One script drives the built `hippo` and a running server, first with the start build, then with the new build. After each step it counts the `audit_log` rows with op `auth_list`.

| Step | Wanted new rows |
|---|---|
| `hippo auth list` (the command line always lists all companies) | 1 |
| `hippo auth list --all --json` | 1 |
| `GET /v1/auth/keys` with an admin key of Alder | 1, company Alder |
| `GET /v1/auth/keys` with the server's host admin | 1 |
| `GET /v1/auth/keys` with a viewer key | the same status and body as start |
| `GET /v1/auth/keys` with a wrong key | 0 |
| `GET /v1/auth/keys?active=maybe` | 0 |

Each row must give the actor, the time, the company and the number of rows shown. No row may hold a key in clear text or a key hash. A store made by the start build must take the row with no change of schema version and no lost key.

## 2. /llms-full.txt

The brief says to leave this point alone if the hand-kept commit gives something that the release tag cannot. The measure is a comparison of `README.md` at the pinned commit, at the release tag and in the npm package. Any difference between the pin and the release is shown in the hand-back.

## 3. The home path check

In a throwaway clone, each of the four forms (with each kind of slash) goes into a new result file in one commit, and the check runs with `--base`. Wanted: exit 1 for each disallowed name, exit 0 for each allowed name, and exit 0 on the branch as it is. The time is the median of five runs of the check at start and new; the difference must be less than 2 seconds. A second time takes the whole tree as added lines, as an upper limit. The report also says which CI job runs the check.
