### Fixed

- **A read-only `settings.json` no longer stops `hippo init` and `hippo setup`.** They ended there, before the daily run and the first git lessons. You now get a warning, and the other steps run.
- **`hippo init` tells you when it added no hooks.** In a project with no agent file it said nothing. It now points to `hippo setup`.
- **The last line of `hippo setup` is true.** A dry run, and a run that found no AI tool, both told you to restart your tool.
- **`hippo doctor` names every missing Claude Code hook.** It checked seven of the nine, so an install with two missing hooks passed.
- **`hippo init` adds no second set of hooks beside the Claude Code plugin.** With both, each step ran twice. `hippo doctor` no longer passes a plugin that is turned off.
- **`hippo doctor` names settings that hippo does not know.** A misspelt key in `config.json` was ignored without a word.
