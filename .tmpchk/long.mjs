// Long notes: one store for each question, each exchange saved by `hippo remember`, then the same recall with the switch off and on.
import fs from 'node:fs';
import { open } from './hippo.mjs';
const [build, k, n] = process.argv.slice(2), here = import.meta.dirname;
const ids = JSON.parse(fs.readFileSync(`${here}/lme-ids.json`, 'utf8')).filter((_, i) => i % n === Number(k));
const data = new Map(JSON.parse(fs.readFileSync('/tmp/lme.json', 'utf8')).filter((q) => ids.includes(q.question_id)).map((q) => [q.question_id, q]));
const iso = (d) => `${d.slice(0, 4)}-${d.slice(5, 7)}-${d.slice(8, 10)}T${d.slice(-5)}:00.000Z`;
for (const id of ids) {
  const q = data.get(id), { hippo, set } = await open(build, `/tmp/long/${id}`), t = Date.now(); let notes = 0;
  const order = q.haystack_sessions.map((_, i) => i).sort((a, b) => (q.haystack_dates[a] < q.haystack_dates[b] ? -1 : q.haystack_dates[a] > q.haystack_dates[b] ? 1 : a - b));
  await hippo(['init', '--no-hooks', '--no-schedule', '--no-learn'], { now: iso(q.haystack_dates[order[0]]) });
  set({ embeddings: { enabled: false } });
  for (const i of order) {
    let cur = [];
    const save = async () => { if (!cur.length) return; await hippo(['remember', cur.map((x) => `${x.role === 'user' ? 'User' : 'Assistant'}: ${x.content}`).join('\n')], { now: iso(q.haystack_dates[i]) }); notes++; cur = []; };
    for (const turn of q.haystack_sessions[i]) { if (turn.role === 'user') await save(); cur.push(turn); }
    await save();
  }
  set({ embeddings: { enabled: 'auto' } });
  await hippo(['embed']); const status = (await hippo(['embed', '--status'])).out.trim();
  const row = { id, notes, status };
  for (const on of [false, true]) {
    set({ keySentences: { enabled: on } });
    for (const budget of ['4000', '1500']) { const r = await hippo(['recall', q.question, '--budget', budget], { now: iso(q.question_date), readOnly: true }); row[`${on ? 'on' : 'off'}${budget}`] = r.out; row[`err${on}${budget}`] = r.err.slice(0, 200); }
  }
  fs.appendFileSync(`/tmp/out/long-${k}.jsonl`, JSON.stringify(row) + '\n');
  console.log(id, notes, status, Math.round((Date.now() - t) / 1000) + 's'); fs.rmSync(`/tmp/long/${id}`, { recursive: true });
}
