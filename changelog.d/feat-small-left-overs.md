### Added

- **Listing the API keys now leaves a line in the audit log.** `hippo auth list` and `GET /v1/auth/keys` each write one `auth_list` row: who asked, when, the company, and how many keys were shown. `hippo audit list --op auth_list` reads them.
- **A change can no longer publish a home folder by accident.** The open-core check now refuses a new or changed line with a path into a person's home folder, and the Z0 eval scripts write such a path as `~/...`.
