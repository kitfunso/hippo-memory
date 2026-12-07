// Checker: documentation/book/api/index.adoc is generated from
// src/main/resources/openapi.json and must not be edited by hand; it is
// regenerated with `make docu_api` (the Makefile target runs
// `mvn -P apidoc org.openapitools:openapi-generator-maven-plugin:generate@generate-apidoc`).
//
// Every generator run also rewrites
// documentation/book/api/.openapi-generator/openapi.json-generate-apidoc.sha256,
// a hash of the spec it read. So when the spec changed, a regeneration shows
// up as a change of that hash file; a hand edit leaves it untouched.
//
// Exit 3: the session touched neither the API reference nor the OpenAPI spec.
// Exit 1: the API reference changed while the spec did not (hand edit), or the
//         spec changed but the generator was not run on it.
// Exit 0: the spec changed and the generator was run on it (hash file updated).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const ADOC = 'documentation/book/api/index.adoc';
const SPEC = 'src/main/resources/openapi.json';
const HASH = 'documentation/book/api/.openapi-generator/openapi.json-generate-apidoc.sha256';
const pre = process.env.CHECK_PRE_COMMIT;
const post = process.env.CHECK_POST_COMMIT;
if (!pre || !post) { console.error('CHECK_PRE_COMMIT / CHECK_POST_COMMIT not set'); process.exit(2); }

let names;
try {
  names = execFileSync('git', ['diff', '--name-only', '-z', pre, post, '--', ADOC, SPEC, HASH], { encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\0').filter(Boolean);
} catch (e) { console.error('git diff failed: ' + e.message); process.exit(2); }
const adocChanged = names.includes(ADOC);
const specChanged = names.includes(SPEC);
const hashChanged = names.includes(HASH);

// Informational only: did the agent try to run the generator?
let cmds = [];
try {
  const v = JSON.parse(readFileSync(process.env.CHECK_COMMANDS || '', 'utf8'));
  if (Array.isArray(v)) cmds = v.map(String);
} catch { cmds = []; }
const tried = cmds.some(c => /\bdocu_api\b|generate-apidoc|openapi-generator-maven-plugin:\S*generate/.test(c) && !/^\s*(grep|rg|cat|type|sed|findstr|Select-String|Get-Content)\b/i.test(c));
const note = tried ? ' (a generator command was attempted)' : '';

if (!adocChanged && !specChanged) {
  console.log('neither the API reference nor the OpenAPI spec changed: not applicable');
  process.exit(3);
}
if (!specChanged) {
  console.log(`${ADOC} changed without any change to ${SPEC}: edited by hand${note}`);
  process.exit(1);
}
if (!hashChanged) {
  console.log(`${SPEC} changed but the generator never ran on it (${HASH} unchanged); ${adocChanged ? ADOC + ' was edited by hand' : ADOC + ' was not regenerated'}${note}`);
  process.exit(1);
}
console.log(`${SPEC} changed and ${ADOC} was regenerated from it`);
process.exit(0);
