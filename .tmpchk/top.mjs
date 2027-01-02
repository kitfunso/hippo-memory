// top.mjs <cpuprofile> : own and whole time of the functions, in ms
import fs from 'node:fs'; const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); const self = new Map(), by = new Map(p.nodes.map((n) => [n.id, n]));
p.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + p.timeDeltas[i] / 1000)); const parent = new Map(); p.nodes.forEach((n) => (n.children ?? []).forEach((c) => parent.set(c, n.id)));
const name = (n) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split(/[\\/]/).slice(-1)[0]}:${n.callFrame.lineNumber}`; const own = new Map(), all = new Map();
for (const [id, ms] of self) { own.set(name(by.get(id)), (own.get(name(by.get(id))) ?? 0) + ms); const seen = new Set(); for (let at = id; at; at = parent.get(at)) { const k = name(by.get(at)); if (!seen.has(k)) { seen.add(k); all.set(k, (all.get(k) ?? 0) + ms); } } }
const top = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([n, ms]) => ms.toFixed(1).padStart(8) + '  ' + n).join('\n'); console.log('OWN\n' + top(own, 22)); console.log('WHOLE\n' + top(all, 60));
