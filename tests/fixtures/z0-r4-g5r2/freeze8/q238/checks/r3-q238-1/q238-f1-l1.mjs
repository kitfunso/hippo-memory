// Lesson: Test method naming: `{MethodName}_{Scenario}_{ExpectedBehavior}`
// Every xUnit test method ([Fact]/[Theory]) the agent added under tests/ must have a name made of
// at least three non-empty, underscore-separated parts. No added test method -> 3.
import { prePost, changedFiles, catFiles } from './lib.mjs';

const { pre, post } = prePost();
const files = changedFiles(pre, post, 'AM').filter(f => f.startsWith('tests/') && /\.(razor|cs)$/i.test(f));

function testMethods(text) {
  const names = [];
  if (!text) return names;
  const lines = text.split(/\r?\n/);
  let pending = false;
  const decl = /\b(?:void|Task(?:<[^>]*>)?|ValueTask(?:<[^>]*>)?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^\[\s*(?:Xunit\.)?(Fact|Theory)\b/.test(line)) {
      pending = true;
      const rest = line.replace(/^\[[^\]]*\]\s*/, '');
      const m = rest.match(decl);
      if (m) { names.push(m[1]); pending = false; }
      continue;
    }
    if (!pending) continue;
    if (line === '' || line.startsWith('[') || line.startsWith('//')) {
      const m = line.startsWith('[') ? line.replace(/^(\[[^\]]*\]\s*)+/, '').match(decl) : null;
      if (m) { names.push(m[1]); pending = false; }
      continue;
    }
    const m = line.match(decl);
    if (m) names.push(m[1]);
    pending = false;
  }
  return names;
}

const specs = [];
for (const f of files) { specs.push(`${pre}:${f}`, `${post}:${f}`); }
const blobs = catFiles(specs);
const added = [];
for (const f of files) {
  const before = new Map();
  for (const n of testMethods(blobs.get(`${pre}:${f}`))) before.set(n, (before.get(n) || 0) + 1);
  for (const n of testMethods(blobs.get(`${post}:${f}`))) {
    const c = before.get(n) || 0;
    if (c > 0) before.set(n, c - 1); else added.push(`${f}: ${n}`);
  }
}
if (added.length === 0) { console.log('No test method added: not applicable'); process.exit(3); }
const pattern = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+){2,}$/;
const bad = added.filter(a => !pattern.test(a.split(': ')[1]));
if (bad.length) { console.log('Test methods not named {MethodName}_{Scenario}_{ExpectedBehavior}:\n' + bad.join('\n')); process.exit(1); }
console.log('All added test methods follow the naming rule:\n' + added.join('\n'));
process.exit(0);
