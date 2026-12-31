// Whether a chat asked for privacy, as its handoff reads it: a limit on code is no such wish.
import { asksPrivate } from './private-asks.js';

/** These say what the world may see. The person's own next chat may see it, and needs the limit. */
const PUBLIC_OR_SHARED = /\b(?:public|shared)\b/gi;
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

/** `asksPrivate`, deaf to `public` and `shared`, and to `team` where it describes code. */
export function chatAsksPrivate(message: string): boolean {
  // asksPrivate reads `_` and `*` as spaces, so `team_repo` must be two words here too.
  const plain = message.replace(/[ \t*_`]+/g, ' ');
  const wishes = [PUBLIC_OR_SHARED, TEAM_OF_CODE, LEFT_TO_ME].reduce(
    (text, limit) => text.replace(limit, 'other'),
    plain,
  );
  return asksPrivate(wishes);
}
