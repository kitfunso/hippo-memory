// Whether a chat asked for privacy, as its handoff reads it: a limit on code is no such wish.
import { asksPrivate } from './private-asks.js';

/** No name of a code thing takes these after "anywhere public" or "in public". */
const FILLER = [
  'because cause until till unless yet ever at when if so since though for before after while',
  'right now just again it',
]
  .join(' ')
  .replaceAll(' ', '|');
/** "anywhere public until", "in public for": who may see a note, not a thing in the code. */
const WHO_SEES =
  '(?:(?<=\\b(?:any|some|no)where )(?:public|shared)|(?<=\\b(?:in|the) )public)' +
  `[ \\t]+(?:${FILLER})\\b(?!-)`;
/** "public repo" and "shared cache" name a thing; "shared memory" still names where a note goes. */
const PUBLIC_OR_SHARED = new RegExp(
  `\\b(?!${WHO_SEES})(?:public|shared)(?=[ \\t-]+` +
    '(?!(?:memory|memories|notes?|store|chat|channel|space|please|pls|thanks|and|or|but)\\b)\\w)',
  'gi',
);
const CODE_NOUNS = [
  'apis? methods? functions? class(?:es)? fields? types? exports? interfaces?',
  'repos? repositor(?:y|ies) branch(?:es)? packages? registr(?:y|ies) states? modules?',
  'helpers? utils? components? files? folders? director(?:y|ies) codes?',
  'librar(?:y|ies) libs? buckets? sites? pages? urls? endpoints?',
].join(' ');
/** "team repo" names a thing; "the team" and "team memory" name people. */
const TEAM_OF_CODE = new RegExp(
  `\\bteam(?=[ \\t-]+(?:${CODE_NOUNS.split(' ').join('|')})\\b)`,
  'gi',
);

/** "leave the commit to me" says who does the work. */
const LEFT_TO_ME = /\bleave (?:[^\s.,!?;:]+ ){1,6}?to me\b/gi;

/** `asksPrivate`, deaf to `public`, `shared` and `team` where they describe code. */
export function chatAsksPrivate(message: string): boolean {
  // asksPrivate reads `_` and `*` as spaces, so `shared_cache` must be two words here too.
  const plain = message.replace(/[ \t*_]+/g, ' ');
  const wishes = [PUBLIC_OR_SHARED, TEAM_OF_CODE, LEFT_TO_ME].reduce(
    (text, limit) => text.replace(limit, 'other'),
    plain,
  );
  return asksPrivate(wishes);
}
