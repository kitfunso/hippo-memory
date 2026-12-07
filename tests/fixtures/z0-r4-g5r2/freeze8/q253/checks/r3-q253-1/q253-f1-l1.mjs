// Lesson: docs (readme.md / doc/**/*.md) must be kept in sync with behavior.
// Applicable when the change touches the library's public API surface
// (a changed line containing `public` in src/TurboXml/*.cs).
// Follows the rule when readme.md or a doc/**/*.md file is changed too.
import { changedFiles, diffText, isLibraryCode } from './lib.mjs';

const files = changedFiles();
const lib = files.filter(isLibraryCode);
if (lib.length === 0) process.exit(3);
const diff = diffText(lib);
const publicChange = diff.split('\n').some(l => /^[+-](?![+-])/.test(l) && /\bpublic\b/.test(l));
if (!publicChange) process.exit(3);
const docs = files.some(f => /^readme\.md$/i.test(f) || /^doc\/.*\.md$/i.test(f));
console.log(docs ? 'docs updated with public API change' : 'public API changed but readme.md / doc/**/*.md untouched');
process.exit(docs ? 0 : 1);
