### Internal

- **An architecture audit of `src/` names 8 module-depth problems, and each fix is a roadmap row.** `docs/audits/architecture-2026-12.html` ranks them by cost to the people who change the code: 3 high, 3 medium and 2 low, each with its file and line evidence. The high ones are a store port that grows one method for each caller, write rules split between the api and the SQLite adapter, and an MCP context that is copied field by field. `ROADMAP.md` Part XXVIII adds rows AR1 to AR8 for the fixes and AR9 for a nightly check on a store of 500,000 rows. No code changed.
