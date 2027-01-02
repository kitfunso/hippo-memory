// A run changes the rule page with one question: what an answer may change, what stays, what counts as read,
// and that only words the user typed reach the page.
import { describe, expect, it } from 'vitest';
import type { Llm, LlmReply } from '../../src/base/ports/llm.js';
import { buildRulePage, type Answered } from '../../src/domain/rule-page/build.js';
import { changesOf } from '../../src/domain/rule-page/change.js';
import {
  checkStart,
  parseCheck,
  parseLines,
  parseNotes,
  type Line,
  type Message,
  type Note,
  type RulePage,
} from '../../src/domain/rule-page/page.js';

const at = (day: number, second = 0): string => new Date(Date.UTC(2026, 0, day, 0, 0, second)).toISOString();
const msg = (day: number, text: string): Message => ({ at: at(day), session: 'abcdef123456', project: 'p', text });
const note = (id: number, day: number, rule: string, quote = rule, project: string | null = 'p'): Note => ({
  id,
  rule,
  applies: 'always',
  at: at(day),
  project,
  quote,
});
const line = (n: number, text: string, from: number[] = [n]): Line => ({ n, text, project: null, from });
const blank: RulePage = { version: 1, readTo: null, nextId: 1, notes: [], page: null, dropped: [] };
const paged = (text: string, day: number): RulePage => ({
  ...blank,
  nextId: 2,
  notes: [note(1, day, text)],
  page: { builtAt: at(day), joinedTo: null, lines: [line(1, text)] },
});

const change = (kind: string, quote: string, rule = '', number: number | null = null) => ({
  do: kind,
  line: number,
  rule,
  everywhere: false,
  quote,
});
const answer = (changes: object[], hidden: number[] = []) => ({
  ok: true as const,
  text: JSON.stringify({ private: hidden, changes }),
});
const NO_JSON: LlmReply = { ok: true, text: 'no idea' };
const texts = (page: RulePage): string[] => (page.page?.lines ?? []).map((l) => l.text);
/** The messages that a question holds. */
const asked = (prompt: string): string[] => [...prompt.matchAll(/^\[\d+\] (.*)$/gm)].map((m) => m[1]);

/** One run over `messages`; `reply` answers each question. */
async function run(page: RulePage | null, messages: Message[], reply: (sent: string[]) => LlmReply) {
  const calls: string[][] = [];
  const saved: Answered[] = [];
  const said: string[] = [];
  const llm: Llm = {
    send: async ({ prompt }) => {
      calls.push(asked(prompt));
      return reply(calls[calls.length - 1]);
    },
  };
  const result = await buildRulePage({
    page,
    messages,
    change: llm,
    save: (_page, answered) => void saved.push(answered!),
    say: (l) => void said.push(l),
    now: at(30),
  });
  return { ...result, calls, said, saved, read: saved.flatMap((s) => s.read) };
}

/** A typed build whose read finds `found` and whose join gives `lines` from it. */
async function typedBuild(page: RulePage, messages: Message[], found: string, quote: string) {
  const prompts: string[] = [];
  const read: Llm = {
    send: async () => ({ ok: true, text: JSON.stringify([{ rule: found, applies: 'always', quote }]) }),
  };
  const join: Llm = {
    send: async ({ prompt }) => {
      prompts.push(prompt);
      if (prompt.startsWith("Below is one user's page")) return { ok: true, text: '[]' };
      return { ok: true, text: JSON.stringify([{ rule: found, from: [1] }]) };
    },
  };
  const result = await buildRulePage({ page, messages, read, join, save: () => {}, say: () => {}, now: at(31) });
  return { lines: texts(result.page), joinPrompt: prompts[0] };
}

describe('T5 a rule that the user took back stays away after the next typed build', () => {
  const old = 'always use tabs here';
  const back = 'forget the tabs rule';
  const messages = [msg(1, old), msg(2, back)];

  it('line made by a run', async () => {
    const made = await run(null, [messages[0]], () => answer([change('add', old, 'Use tabs.')]));
    expect(texts(made.page)).toEqual(['Use tabs.']);
    const gone = await run(made.page, [messages[1]], () => answer([change('remove', back, '', 1)]));
    expect(texts(gone.page)).toEqual([]);
    expect((await typedBuild(gone.page, messages, 'Use tabs.', old)).lines).toEqual([]);
  });

  it('line made by a typed build', async () => {
    const gone = await run(paged('Use tabs.', 1), [messages[1]], () => answer([change('remove', back, '', 1)]));
    expect(gone.page.dropped).toEqual([{ text: 'Use tabs.', at: at(2) }]);
    expect((await typedBuild(gone.page, messages, 'Use tabs.', old)).lines).toEqual([]);
  });

  it('no line yet: the take-back words reach the next join', async () => {
    const gone = await run(null, [messages[1]], () => answer([change('remove', back)]));
    const next = await typedBuild(gone.page, messages, 'Use tabs.', old);
    expect(next.joinPrompt).toContain(`- [2026-01-02] ${back}`);
  });

  it('no page yet: the page then has no lines, and no build counts as unfinished', async () => {
    const gone = await run(null, [messages[1]], () => answer([change('remove', back)]));
    expect(gone.page.page).toEqual({ builtAt: expect.any(String), joinedTo: null, lines: [] });
  });

  it('no line yet, and the answer gives the rule: code keeps it away', async () => {
    const gone = await run(null, [messages[1]], () => answer([change('remove', back, 'Use tabs.')]));
    expect((await typedBuild(gone.page, messages, 'Use tabs.', old)).lines).toEqual([]);
  });
});

describe('T6 an older message that is written late changes no newer line', () => {
  const late = msg(2, 'use tabs in these files');

  it.each([
    ['add of the same words', change('add', 'use tabs in these', 'Use spaces.')],
    ['replace', change('replace', 'use tabs in these', 'Use tabs.', 1)],
    ['remove', change('remove', 'use tabs in these', '', 1)],
  ])('%s', async (_name, row) => {
    const page = paged('Use spaces.', 5);
    const got = await run(page, [late], () => answer([row]));
    expect([texts(got.page), got.page.dropped, got.read]).toEqual([['Use spaces.'], [], [late.at]]);
  });

  it('an add of a rule that a later message took back', async () => {
    const page: RulePage = { ...blank, dropped: [{ text: 'Use tabs.', at: at(5) }] };
    const got = await run(page, [late], () => answer([change('add', 'use tabs in these', 'Use tabs.')]));
    expect(texts(got.page)).toEqual([]);
  });
});

it('T9 a message whose own call fails three times counts as read, and the other one is saved', async () => {
  const bad = msg(1, 'this one breaks the answer');
  const good = msg(2, 'always write dates in full');
  const got = await run(null, [bad, good], (sent) => {
    if (sent.length === 2 || sent[0] === bad.text) return NO_JSON;
    return answer([change('add', good.text, 'Write dates in full.')]);
  });
  expect(got.calls.map((c) => c.length)).toEqual([2, 1, 1, 1, 1]);
  expect([got.kind, got.read, texts(got.page)]).toEqual(['done', [bad.at, good.at], ['Write dates in full.']]);
});

it('T9 one message in a call is asked three times in all', async () => {
  const got = await run(null, [msg(1, 'anything at all')], () => ({ ok: false, failure: { kind: 'empty' } }));
  expect([got.calls.length, got.read]).toEqual([3, [at(1)]]);
});

it('T36 an answer that cannot be read sends its messages one by one', async () => {
  const messages = [msg(1, 'always write dates in full'), msg(2, 'always ask before a push')];
  const got = await run(null, messages, (sent) =>
    sent.length === 2 ? NO_JSON : answer([change('add', sent[0], `Rule: ${sent[0]}.`)]),
  );
  expect(got.calls.map((c) => c.length)).toEqual([2, 1, 1]);
  expect(texts(got.page)).toEqual([`Rule: ${messages[1].text}.`, `Rule: ${messages[0].text}.`]);
});

it.each([
  ['Chinese', '请始终用中文回复我', '始终用中文回复', '始终用英文回复'],
  ['Japanese', 'コミットの前に必ず聞いてください', '必ず聞いてください', '必ず知らせてください'],
  ['Thai', 'อย่าพุชโดยไม่ถาม', 'พุชโดยไม่ถาม', 'ลบโดยไม่ถาม'],
])('T12 a %s quote is accepted when true and refused when false', (_name, text, held, made) => {
  const count = (quote: string) =>
    changesOf(answer([change('add', quote, 'Rule.')]).text, { lines: [], messages: [msg(1, text)] })?.changes.length;
  expect([count(held), count(made)]).toEqual([1, 0]);
});

it('T25 a remove with an empty rule passes the quote check, and a false quote does not', () => {
  const call = { lines: [line(1, 'Use tabs.')], messages: [msg(2, 'forget the tabs rule')] };
  const got = (quote: string) => changesOf(answer([change('remove', quote, '', 1)]).text, call)?.changes;
  expect(got('forget the tabs rule')).toMatchObject([{ do: 'remove', line: { n: 1 } }]);
  expect(got('drop all of the rules')).toEqual([]);
});

it('T32 changesOf gives back the number of each message that the answer marks', () => {
  const call = { lines: [], messages: [msg(1, 'a'), msg(2, 'b'), msg(3, 'c')] };
  expect(changesOf(answer([], [1, 3]).text, call)?.private).toEqual([1, 3]);
  // With no list, nothing says which messages are private.
  expect(changesOf('{"changes": []}', call)).toBeUndefined();
  expect(changesOf('[1]', call)).toBeUndefined();
});

it('T35 a number in private changes no line by itself', async () => {
  const page = paged('Use spaces.', 1);
  const got = await run(page, [msg(2, 'this is only for me')], () => answer([], [1]));
  expect([got.page, got.read]).toEqual([page, [at(2)]]);
});

describe('a run', () => {
  it('asks about at most 20 messages in a call, oldest first, and leaves readTo', async () => {
    const messages = Array.from({ length: 21 }, (_, i) => msg(21 - i, `message ${21 - i}`));
    const got = await run({ ...blank, readTo: at(0) }, messages, () => answer([]));
    expect(got.calls.map((c) => c.length)).toEqual([20, 1]);
    expect([got.calls[0][0], got.page.readTo, got.read.length]).toEqual(['message 1', at(0), 21]);
  });

  it.each<[string, LlmReply]>([
    ['no answer in time', { ok: false, failure: { kind: 'unreadable', message: 'late' } }],
    ['a limit', { ok: false, failure: { kind: 'http', status: 429, detail: 'limit' } }],
  ])('stops on %s, and no message counts as read', async (_name, reply) => {
    const got = await run(null, [msg(1, 'a'), msg(2, 'b')], () => reply);
    expect([got.kind, got.calls.length, got.read]).toEqual(['stopped', 1, []]);
  });

  it('applies the changes of one answer in the order of the messages', async () => {
    const messages = [msg(2, 'use four spaces here'), msg(3, 'make that two spaces')];
    const got = await run(paged('Use tabs.', 1), messages, () =>
      answer([
        change('replace', 'make that two spaces', 'Use two spaces.', 1),
        change('replace', 'use four spaces here', 'Use four spaces.', 1),
      ]),
    );
    expect(texts(got.page)).toEqual(['Use two spaces.']);
  });

  it('gives the same answer to a project that has no page yet', async () => {
    const got = await run(null, [msg(1, ASK)], () => answer([change('add', ASK, 'Ask first.')]));
    expect(texts(got.saved[0].again(null)!)).toEqual(['Ask first.']);
  });

  it('ends as stopped when the page is not saved, and asks no more', async () => {
    let calls = 0;
    const llm: Llm = {
      send: async () => {
        calls++;
        return answer([]);
      },
    };
    const messages = Array.from({ length: 21 }, (_, i) => msg(i + 1, `message ${i + 1}`));
    const result = await buildRulePage({
      page: null,
      messages,
      change: llm,
      save: () => null,
      say: () => {},
      now: at(30),
    });
    expect([result.kind, calls]).toEqual(['stopped', 1]);
  });

  it('gives the same answer to a newer page, unless a named line has other words there', async () => {
    const got = await run(paged('Use tabs.', 1), [msg(2, 'use spaces from now')], () =>
      answer([change('replace', 'use spaces from now', 'Use spaces.', 1)]),
    );
    const newer = paged('Use tabs.', 1);
    const more = { ...newer, page: { ...newer.page!, lines: [...newer.page!.lines, line(7, 'Other.', [])] } };
    expect(texts(got.saved[0].again(more)!)).toEqual(['Use spaces.', 'Other.']);
    expect(got.saved[0].again(paged('Use tabs in Go.', 1))).toBeNull();
  });
});

const ASK = 'always ask before a release';
// Words a model can take from what Claude Code tells it; the last column is how a user might type them.
const FIVE = [
  ['address', 'Send it to jo@acme.com today.', 'SEND IT TO JO@ACME.COM TODAY'],
  ['home', 'Keep notes in C:\\Users\\jo\\notes.', 'keep notes in c:/users/jo/notes'],
  ['name', 'Ask Mallory before a release.', 'ASK MALLORY BEFORE A RELEASE'],
  ['number', 'Keep lines under 120 characters.', 'KEEP LINES UNDER 120 CHARACTERS'],
  ['path', 'Run scripts/check.sh before a push.', 'run SCRIPTS\\CHECK.SH before a push'],
] as const;

type Site = (rule: string, typed: string) => Promise<readonly string[]>;
const notesOf = (typed: string): Note[] => [note(10, 1, 'Ask first.', typed)];
const checked = (rule: string, typed: string, lines: Line[], row: { new?: string; line?: number; text?: string }) => {
  const notes = notesOf(typed);
  const got = parseCheck(JSON.stringify([{ notes: [1], ...row }]), notes, checkStart(notes, lines), [])!;
  return got.lines.map((l) => l.text);
};
const SITES: readonly (readonly [string, Site])[] = [
  [
    'an add of a run',
    async (rule, typed) => {
      const got = await run(null, [msg(1, `${ASK}. ${typed}`)], () => answer([change('add', ASK, rule)]));
      return texts(got.page);
    },
  ],
  [
    'a replace of a run',
    async (rule, typed) => {
      const row = change('replace', ASK, rule, 1);
      return texts((await run(paged('Ask first.', 0), [msg(1, `${ASK}. ${typed}`)], () => answer([row]))).page);
    },
  ],
  [
    'a note of the typed build',
    async (rule, typed) => {
      const found = JSON.stringify([{ rule, applies: 'always', quote: ASK }]);
      return parseNotes(found, [msg(1, `${ASK}. ${typed}`)], 1)!.map((n) => n.rule);
    },
  ],
  [
    'a line of its join',
    async (rule, typed) => parseLines(JSON.stringify([{ rule, from: [1] }]), notesOf(typed), [])!.map((l) => l.text),
  ],
  ['a new line of its check', async (rule, typed) => checked(rule, typed, [], { new: rule })],
  [
    'a changed line of its check',
    async (rule, typed) => checked(rule, typed, [line(1, 'Ask first.', [10])], { line: 1, text: rule }),
  ],
];

describe.each(SITES)('%s', (_site, kept) => {
  it.each(FIVE)('T41 holds no %s that nobody typed', async (_kind, rule) => {
    expect(await kept(rule, 'thanks')).not.toContain(rule);
  });

  it.each(FIVE)('T42 keeps a %s that the user typed in another form', async (_kind, rule, typed) => {
    expect(await kept(rule, typed)).toContain(rule);
  });
});

it('T41 the old line stays, and the log names the kind without the words', async () => {
  const got = await run(paged('Ask first.', 0), [msg(1, ASK)], () =>
    answer([change('replace', ASK, 'Ask Mallory first.', 1)]),
  );
  expect(texts(got.page)).toEqual(['Ask first.']);
  expect(got.said).toEqual(['Left out, because you never typed some of its words: 1 (name).']);
});

it('T42 keeps a part that only the old line holds', async () => {
  const old = 'Run scripts/check.sh first.';
  const next = 'Run scripts/check.sh first, then ask.';
  const got = await run(paged(old, 0), [msg(1, ASK)], () => answer([change('replace', ASK, next, 1)]));
  expect(texts(got.page)).toEqual([next]);
});

it("T42 keeps the project's name in a line of the typed build", () => {
  const notes = [note(1, 1, 'Ask first.', ASK, 'github.com/acme/birch')];
  const lines = parseLines('[{"rule": "Ask first in Birch.", "from": [1]}]', notes, []);
  expect(lines?.map((l) => l.text)).toEqual(['Ask first in Birch.']);
});
