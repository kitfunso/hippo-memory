### Added

- **Six audit ops for add-ons that sign admins in and give admin rights: `admin_signin`, `admin_signin_refused`, `admin_session_end`, `admin_grant`, `admin_ungrant` and `held_text_shown`.** `hippo audit list --op` and `GET /v1/audit?op=` accept them. Core writes none of them itself.
