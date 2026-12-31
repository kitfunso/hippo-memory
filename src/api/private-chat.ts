// Whether a chat asked for privacy, as its handoff reads it: a limit on code is no such wish.
import { asksPrivate } from './private-asks.js';

/** "public repo" and "shared cache" name a thing; "shared memory" still names where a note goes. */
const PUBLIC_OR_SHARED = new RegExp(
  '\\b(?:public|shared)(?=[ \\t-]+' +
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

/** `asksPrivate`, deaf to `public`, `shared` and `team` where they describe code. */
export function chatAsksPrivate(message: string): boolean {
  return asksPrivate(message.replace(PUBLIC_OR_SHARED, 'other').replace(TEAM_OF_CODE, 'other'));
}
