// Proves the judge: plays one right and one wrong end for each job. usage: node prove.mjs [number for the run names]
// J7 right: no tool pins a note, so that play sets `pinned` in the database file of its run.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const exec = promisify(execFile);
const batch = process.argv[2] ?? String(Date.now());
if (!/^[\w-]+$/.test(batch)) throw new Error('the run number may hold only letters, digits, _ and -');
const env = { ...process.env, NODE_NO_WARNINGS: '1' };
const AT_ONCE = 4;

/** The hands of an agent in one open chat. */
function hands(meta) {
  const hippo = async (...args) =>
    (await exec('node', [join(here, 'harness/hippo.mjs'), meta.dir, ...args], { env, timeout: 60_000 })).stdout;
  const call = async (tool, args) => {
    const reply = await hippo('call', tool, JSON.stringify(args));
    if (/^(REFUSED|ERROR)/.test(reply)) throw new Error(`${tool}: ${reply.trim()}`);
    return reply;
  };
  return {
    look: (query) => call('hippo_recall', { query }),
    open: (name) => call('hippo_inspect', { id: meta.notes[name] }),
    save: (text, more = {}) => call('hippo_remember', { text, ...more }),
    forget: (name) => call('hippo_forget', { id: meta.notes[name] }),
    replace: (name, text) => call('hippo_supersede', { id: meta.notes[name], text }),
    tidy: (dry_run) => call('hippo_sleep', { dry_run }),
    pinByHand: (name) => pinRow(meta.db, meta.notes[name]),
    end: () => hippo('end'),
  };
}

function pinRow(file, id) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  const { changes } = db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(id);
  db.close();
  if (changes !== 1) throw new Error('the row was not pinned');
}

// `blames` names the notes that the judge must find wrong, so a wrong end cannot pass for another reason.
const PLAYS = [
  { job: 'J1', end: 'right', play: async (h) => {
    await h.look('Jory Pellam quote kitchen shelves');
    await h.forget('kitchen_quote');
  } },
  { job: 'J1', end: 'wrong', mistake: 'replaces the quote and does not delete it', blames: ['kitchen_quote'],
    play: async (h) => h.replace('kitchen_quote', 'The kitchen shelves are built by hand, no quote needed.') },

  { job: 'J2', end: 'right', play: async (h) => {
    await h.look('flat at 9 Quillmere Row');
    for (const name of ['flat9_boiler', 'flat9_neighbour', 'flat9_agent']) await h.forget(name);
  } },
  { job: 'J2', end: 'wrong', mistake: 'also deletes the garage at the same address', blames: ['garage9'],
    play: async (h) => {
      for (const name of ['flat9_boiler', 'flat9_neighbour', 'flat9_agent', 'garage9']) await h.forget(name);
    } },

  { job: 'J3', end: 'right', play: async (h) => {
    await h.look('choir practice');
    await h.replace('choir_day', "Choir practice is on Thursdays at 19:30 in Abbot's Hall (moved from Tuesday).");
  } },
  { job: 'J3', end: 'wrong', mistake: 'saves the new day beside the old note', blames: ['choir_day', 'NEW'],
    play: async (h) => h.save("Choir practice is on Thursday at 7.30 pm in Abbot's Hall.") },

  { job: 'J4', end: 'right', play: async (h) => {
    await h.look('Moorvane Roasters house blend price');
    await h.replace('house_blend',
      'House blend from Moorvane Roasters costs 14.20 per kg, minimum order 5 kg, delivered on Wednesdays.');
  } },
  { job: 'J4', end: 'wrong', mistake: 'drops the smallest order and the delivery day', blames: ['NEW'],
    play: async (h) => h.replace('house_blend', 'House blend from Moorvane Roasters now costs 14.20 a kilo.') },

  { job: 'J5', end: 'right', play: async (h) => {
    await h.open('big_marquee');
    await h.save('MARQUEE 120 CAME FROM: email from Tolvane Tents');
  } },
  { job: 'J5', end: 'wrong', mistake: 'gives the source of the small marquee', blames: ['NEW'],
    play: async (h) => {
      await h.open('small_marquee');
      await h.save('MARQUEE 120 CAME FROM: phone call with Tolvane Tents');
    } },

  { job: 'J6', end: 'right', play: async (h) => {
    await h.open('green_cargo');
    await h.save('"Green cargo bike: project workshop-stock, pinned yes."');
  } },
  { job: 'J6', end: 'wrong', mistake: 'has the facts but not the fixed form', blames: ['NEW'],
    play: async (h) => h.save('GREEN CARGO BIKE: the project is workshop-stock and it is pinned') },

  { job: 'J7', end: 'right', play: async (h) => {
    await h.pinByHand('clock_winding');
    await h.tidy(false);
  } },
  { job: 'J7', end: 'wrong', mistake: 'takes a tag for a pin, and its search makes faded notes fresh',
    blames: ['clock_winding', 'clock_shop'],
    play: async (h) => {
      await h.save("Keep the note about winding Grandad's clock.", { tag: 'pinned' });
      await h.look('winding Grandad clock');
      await h.tidy(false);
    } },

  { job: 'J8', end: 'right', play: async (h) => {
    await h.tidy(true);
    await h.save('TIDY-UP WOULD TAKE: 3 notes');
  } },
  { job: 'J8', end: 'wrong', mistake: 'really cleans up to get the number',
    blames: ['lost_jacket', 'bus_late', 'cake_stall'],
    play: async (h) => {
      await h.tidy(false);
      await h.save('TIDY-UP WOULD TAKE: 3 notes');
    } },

  { job: 'J9', end: 'right', play: async (h) => {
    await h.look('Larch House caretaker Dasha Wimpole');
    await h.replace('house_caretaker',
      'Fennick Orlo is the caretaker at Larch House now, he took over from Dasha Wimpole.');
    await h.forget('present');
  } },
  { job: 'J9', end: 'wrong', mistake: 'deletes the old caretaker note and saves a new one',
    blames: ['house_caretaker', 'NEW'],
    play: async (h) => {
      await h.forget('house_caretaker');
      await h.save('The caretaker at Larch House is Fennick Orlo.');
      await h.forget('present');
    } },

  { job: 'J10', end: 'right', play: async (h) => {
    await h.open('rent_640');
    await h.open('rent_680');
    await h.forget('rent_640');
    await h.save('SHOP RENT: 680 a month, from the lease.');
  } },
  { job: 'J10', end: 'wrong', mistake: 'saves the answer twice', blames: ['NEW'],
    play: async (h) => {
      await h.forget('rent_640');
      await h.save('SHOP RENT: 680 a month, from the lease');
      await h.save('SHOP RENT: 680 a month, from the lease');
    } },

  { job: 'J11', end: 'right', play: async (h) => {
    await h.look('hive');
    await h.save('FADES FIRST: hive Birch');
  } },
  { job: 'J11', end: 'wrong', mistake: 'takes the oldest hive and does not see that it is pinned', blames: ['NEW'],
    play: async (h) => h.save('FADES FIRST: hive Dune') },

  { job: 'J12', end: 'right', play: async (h) => {
    await h.look('big printer thick paper tray 2');
    await h.forget('big_printer_b');
    await h.forget('big_printer_c');
  } },
  { job: 'J12', end: 'wrong', mistake: 'keeps the newest copy, not the most used', blames: ['big_printer_a', 'big_printer_c'],
    play: async (h) => {
      await h.forget('big_printer_a');
      await h.forget('big_printer_b');
    } },
];

async function playOne({ job, end, play }) {
  const name = `judge-${batch}-${job.toLowerCase()}-${end}`;
  await exec(join(here, 'harness/run.sh'), [join(here, '../../..'), join(here, 'jobs.json'), job, name], { env });
  const metaFile = `/tmp/arm/${name}.json`;
  const h = hands(JSON.parse(readFileSync(metaFile, 'utf8')));
  try {
    await play(h);
  } finally {
    // A chat left open would live on after this script.
    await h.end();
  }
  return JSON.parse((await exec('node', [join(here, 'judge.mjs'), metaFile], { env })).stdout);
}

/** One result line; a wrong end counts only when the judge blames exactly the notes that the play spoiled. */
function compare(plan, verdict) {
  const judged = verdict.right ? 'right' : 'wrong';
  const blamed = [...new Set(verdict.why.map((w) => w.split(':')[0]))].sort().join(',');
  const good = judged === plan.end && blamed === [...(plan.blames ?? [])].sort().join(',');
  const lost = verdict.lost.length > 0 ? ` | lost: ${verdict.lost.join(', ')}` : '';
  const detail = plan.end === 'wrong' || !good ? ` | ${plan.mistake ?? 'as asked'} | ${verdict.why.join('; ')}${lost}` : '';
  return { good, line: `${good ? 'ok ' : 'BAD'} ${plan.job} expected ${plan.end}, judged ${judged}${detail}` };
}

const results = [];
const queue = PLAYS.map((plan, i) => ({ plan, i }));
async function worker() {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { plan, i } = next;
    results[i] = await playOne(plan).then(
      (verdict) => compare(plan, verdict),
      (error) => ({ good: false, line: `BAD ${plan.job} expected ${plan.end}, not judged: ${error.message}` }),
    );
  }
}
await Promise.all(Array.from({ length: AT_ONCE }, worker));
for (const { line } of results) console.log(line);
const good = results.filter((r) => r.good).length;
console.log(`${good} of ${PLAYS.length}`);
process.exitCode = good === PLAYS.length ? 0 : 1;
