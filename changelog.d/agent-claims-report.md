### Added

- **`check-agent-inventory` now reads what the website and the README say about agents.** It read no website claim before. It lists each claim in the agent rows of the home page and the shared memory page, and in the README "Works with" line, that says more than `docs/integrations/agent-inventory.json`, with file and line. It also counts the claims it read and lists the ones it could not read. These findings are a report: they never fail the check.
