// The label a person puts before a fact ("Rule: ..."): capture cuts it from the text it stores, and
// a delete marks the text without it.

/** Labels that correct the agent, as pattern text. */
export const CORRECTIONS = String.raw`no|yes,? keep doing that`;
export const LEAD_LABEL = new RegExp(
  String.raw`^(?:decision|plan|rule|important|critical|remember|${CORRECTIONS}|error|bug|gotcha|` +
    String.raw`watch out|careful|warning|caveat|trap|don't forget|easy to miss):\s*`,
  'i',
);

/** A sentence as capture stores it: its lead label and closing marks trimmed. */
export function statedText(sentence: string): string {
  return sentence
    .replace(LEAD_LABEL, '')
    .replace(/[.!?\s]+$/, '')
    .trim();
}
