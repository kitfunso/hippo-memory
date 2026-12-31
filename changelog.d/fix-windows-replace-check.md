### Fixed

- **A write no longer fails on Windows while another hippo process replaces the same file.** The look for write access before the replace could throw `EPERM` in that moment. On Windows hippo now looks only when the file is read-only, and still refuses a read-only file.
