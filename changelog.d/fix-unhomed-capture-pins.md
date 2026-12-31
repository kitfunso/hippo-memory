### Fixed

- **A rule that an old release pinned with no project no longer prints inside a project.** Releases before 3.20.0 pinned a rule that you stated outside a project and saved no project on it, so every project's prompts got it. Hippo cannot know its project, so it now prints only outside a project. `hippo recall` still finds it, and no database step is needed. `hippo doctor` says how many of these rules are still pinned. `hippo audit repair --global --pins` lists them, and `--apply` takes the pins off and keeps the notes. This also works when `HIPPO_HOME` has another name.
