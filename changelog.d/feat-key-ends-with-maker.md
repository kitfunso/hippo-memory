### Added

- **A key that a signed-in person made can now end with that person.** Set `keyMakerActive` on `serve()`: hippo asks it if the maker of a key is still in the company login, at most once a minute for each person. Within 60 seconds after the person leaves, their keys get a 401 that says why. This covers keys made over `POST /v1/auth/keys`, with `authCreate`, `authCreateHookKey` and `authCreateSelf`. A key made on the server machine stays. Without the option nothing changes, so somebody must revoke the keys by hand.
- **`hippo auth list` shows who made each key**, in a new last column `maker`. `--json` and `GET /v1/auth/keys` have a new field `maker`; `ownerSubject` keeps its meaning. A key made over `POST /v1/auth/keys` before this version has no maker, and the list shows `-`.
- `hippo forget --person` with `--also user:<id>` also stops the keys that this person made for somebody else. The list says so before you confirm.

### Known limitations

- An older hippo on the same store reads the new maker text as the owner of the key. All keys that one admin made for other people then share one rate limit, one key list and one personal scope, so one colleague can read the personal notes of another. Move each server on a store to this version before an admin makes new keys. Before you go back to an older version, revoke the keys that admins made for others.
- If you wrote your own store: `owner_subject` can now hold `api_key:made-by:<subject>`. Keep the text as it is and return it from `findApiKey`, or the key outlives its maker. Match it too when your store forgets a person.
