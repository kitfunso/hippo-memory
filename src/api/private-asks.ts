// The words with which a person asks to keep something to themselves. English only, and wide on purpose:
// a false hit keeps a note with its writer, and never shares one.

const words = (...list: readonly string[]): string => `(?:${list.join('|')})`;
/** Up to `n` words with no mark between them. */
const upTo = (n: number): string => `(?:[^\\s.,!?;:]+ ){0,${n}}?`;

const IT = words('this', 'that', 'it', 'these', 'those', 'them');
const NOT = "(?:n't|\\b(?:(?:can)?not|never|no|stop|(?:do|does|did|should|must|ca|wo|is)nt))";
const GROUP = words(
  'team',
  'group',
  'company',
  'others',
  'colleagues?',
  'co-?workers?',
  'team-?mates?',
);
const PEOPLE = words(
  `(?:(?:the|my|our|your) )?(?:(?:whole|entire|other|rest of (?:the|my|our)) )?${GROUP}`,
  'the rest(?: of (?:them|us))?',
  'other people',
  'any ?(?:one|body)(?: else)?',
  'every ?(?:one|body)(?: else)?',
  '(?:some|no) ?(?:one|body) else',
);
/** Where a saved note would reach them. A bare "public" or "shared" names other things too. */
const REACH = words(PEOPLE, '(?:the )?shared (?:memory|notes?)');
const HEAR = 'see(?:s|ing)?|read(?:s|ing)?|know(?:s|ing)?|hear(?:s|ing)?|find(?:s|ing)? out';
const PASS = words(
  ...'shar(?:e|ed|ing) sync(?:ed|ing)? spread(?:ing)? broadcast(?:ing)? leak(?:ed|ing)?'.split(' '),
  ...'publish push post show put add store save send pass mention repeat go(?:es|ing)? get'.split(
    ' ',
  ),
  'end up',
);
/** "keep this private" says it, "keep this private field" does not. */
const AFTER = words(
  ...'for and so but because cause please pls plz that about to from with thanks thx'.split(' '),
  ...'ok okay though tho yet then now btw as since unless until if when i we only just'.split(' '),
  ..."also anyway too here around not do don't haha lol".split(' '),
  'by the way',
);
const END = `(?=\\W*$| ?[.,;:!?()"]| - | ${AFTER}\\b)`;
const OWN = words(
  ...'preference setting rule note taste matter reminder habit quirk thing arrangement'.split(' '),
);
const KEEP = words(...'keep kept stay leave mark treat hold save store remember'.split(' '));
const SPREAD = 'shar(?:e|ed|ing)|sync(?:ed|ing)?|unshare|broadcast|spread|snitch';

/** "Do not keep this private" asks for the opposite. */
const UNDO =
  "(?<!(?:(?:\\b(?:do|does|should|must|need) not|\\bnever|\\b(?:do|does|should|must|need)n't|\\bdont)" +
  '(?: (?:need|have) to)?|\\bno need to|\\bstop) )';

const ASKS = new RegExp(
  [
    // Only for me.
    '(?<!not )\\b(?:just|only|strictly|purely|solely) for (?:me|myself|you)\\b(?! to\\b)' + END,
    `\\b(?:for|with) (?:me|myself|my \\w+)[ -](?:only|alone|personally)\\b${END}`,
    '\\b(?:mine (?:only|alone)|(?:only|just|strictly) mine)\\b',
    `\\bmy own (?:preference|thing|rule|setting|taste|stuff|habit|quirk)s?\\b${END}`,
    '\\b(?:a|strictly|just|only) (?:me|my) thing\\b|\\bme-only\\b',
    `\\b(?:restrict|limit|lock|visible|local|confidential|private)(?:e?d)? ${upTo(1)}to (?:me|myself|us)\\b`,
    '\\bstay(?:s|ing)? (?:with me|private)\\b',
    '(?:^|[.!?] )(?:only|just) (?:me|i need this|for my \\w+)\\b',
    '\\b(?:just|only) my (?:own )?(?:preference|taste|habit|quirk|opinion)\\b',
    // Between us.
    `\\bbetween (?:us|you and me|me and you|the two of us)(?! two\\b| and\\b)\\b${END}`,
    '\\b(?:my|your) (?:eyes|ears) only\\b|\\boff the record\\b|\\bshh+\\b',
    // Private, in so many words.
    `\\b(?:personal|private) ${OWN}s?\\b${END}`,
    `${UNDO}\\b${KEEP}(?:s|ing)? (?:${IT}|the last \\w+) (?:\\w+ ){0,3}?` +
      `(?:private|privately|personal|confidential|quiet)\\b${END}`,
    `${UNDO}\\b(?:keep|save|hold)(?:ing)? ${upTo(6)}to (?:myself|yourself|me)\\b${END}`,
    `\\b(?:th(?:is|at|ese|ose)|which|(?:what|thing|message) i \\S+(?: \\S+){0,4})(?:'s| is| was|s) (?!not |no )` +
      `${upTo(2)}(?:private|personal|confidential)\\b${END}`,
    '(?:^|[.!?,;] )private(?= ?(?:[.!?,;:(]|$))|\\bremember, privately\\b',
    // Not for the others.
    `\\b(?:keep|leave|hide|take|stay)(?:s|ing)? ${upTo(4)}(?:from|out of|off|away from) ${REACH}\\b`,
    `${NOT} (?:\\w+ )?(?:to )?(?:tell(?:ing)?|show(?:ing)?) ${PEOPLE}\\b`,
    // "Never post keys in the team channel" names a thing, so it is a rule for everyone.
    `${NOT} (?:\\w+ ){0,2}?(?:${IT} )?${PASS} (?:${IT} (?:\\w+ )?)?` +
      `(?:with|w/|to|in|into|on|onto|for|anywhere)(?: in)? ${REACH}\\b`,
    `${NOT} (?:be |to be |supposed to be |meant to be )?(?:${SPREAD})` +
      `(?: (?:${IT}(?: \\w+)?|(?:my|what)(?: \\w+){1,3}))?${END}`,
    `${NOT} tell(?= ?[.!,]|\\W*$)|\\btell no ?(?:one|body)\\b|\\bunshare\\b|\\bno (?:team )?sharing\\b`,
    `${NOT} (?:want|let|like|need|have|ready for) ${upTo(3)}${PEOPLE} ` +
      `${upTo(3)}(?:${HEAR}|inherit)\\b`,
    `${NOT} (?:want|let) \\w+ (?:to )?(?:${HEAR}) (?:this|that|it)\\b`,
    `\\b${PEOPLE} ${upTo(1)}\\S*${NOT} ${upTo(3)}(?:${HEAR}|follow)\\b`,
    `\\bno ?(?:one|body) else(?: ${upTo(3)}(?:${HEAR})\\b|(?=\\W*$|[.,;:]))`,
    `\\b(?:not|isn't|isnt) (?:a |for |with |to |something |anything )?(?:for )?` +
      `${PEOPLE}(?:'s|s)?(?: (?:rule|thing|note|one|matter|decision))?\\b${END}`,
  ].join('|'),
  'i',
);

/** Code with the word on a line of its own: C++ and Ruby over an indented line, and a field. */
const CODE_LINE = /^(?:[ \t]+private:?|private:(?=[ \t]*\r?\n[ \t])|[ \t]*private: *\S+)[ \t]*$/gm;
/** The end of a line can end the wish or only wrap it, so a message is read both ways. */
const LINE_ENDS = [' . ', ' '];

/** Whether a person asks in `message` that something stays theirs alone. */
export function asksPrivate(message: string): boolean {
  const text = `\n${message.replace(CODE_LINE, '')}`
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, ' - ')
    .replace(/[ \t\r*_]+/g, ' ');
  return LINE_ENDS.some((end) =>
    // The marks of a list, a quote or a heading go with the line's start.
    ASKS.test(text.replace(/ ?\n[\s>#-]*/g, end).trim()),
  );
}

/** What an agent writes when it heard that wish. */
export const KEPT_FOR_YOU = 'Kept for you only.';

/** Whether a person asks for privacy in one of the chat's messages, or its agent heard it. */
export function chatAsksPrivate(
  turns: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[],
): boolean {
  return turns.some(({ role, text }) =>
    role === 'user' ? asksPrivate(text) : text.includes(KEPT_FOR_YOU),
  );
}
