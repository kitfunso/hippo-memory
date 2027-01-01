import type { MemoryEntry } from '../../base/memory/entry.js';
import { searchTags } from '../../base/util/trust-tags.js';
import { CONFLICT_STOPWORDS } from '../../base/util/stopwords.js';
import { findableText } from '../../base/memory/lead-in.js';
import { foldLatinAccents, indexTokenize, queryTokenize } from '../../base/util/tokenize.js';

/** Tokenized BM25 corpus; build it once with `buildCorpus` and reuse it across queries on the
 * same entry set. */
export interface BM25Corpus {
  docs: string[][]; // tokenized documents
  avgLen: number;
  df: Map<string, number>; // document frequency per term
  N: number; // total documents
}

const BM25_K1 = 1.5;
const BM25_B = 0.75;

/** The text BM25 indexes for an entry: its findable text followed by its tags. */
export function entryText(entry: MemoryEntry): string {
  return `${findableText(entry)} ${searchTags(entry.tags).join(' ')}`;
}

/** Whether an entry's indexed text holds a word of `query`, or a longer word around it. */
export function holdsWordOf(query: string): (entry: MemoryEntry) => boolean {
  const terms = queryTokenize(query);
  return (entry) => {
    const text = foldLatinAccents(entryText(entry)).toLowerCase();
    return terms.some((t) => text.includes(t));
  };
}

export function buildCorpus(texts: string[]): BM25Corpus {
  const docs = texts.map((text) => indexTokenize(text));
  const N = docs.length;
  const df = new Map<string, number>();

  let totalLen = 0;
  for (const doc of docs) {
    totalLen += doc.length;
    const seen = new Set<string>();
    for (const term of doc) {
      if (!seen.has(term)) {
        df.set(term, (df.get(term) ?? 0) + 1);
        seen.add(term);
      }
    }
  }

  const avgLen = N > 0 ? totalLen / N : 1;
  return { docs, avgLen, df, N };
}

/** How rare `term` is in the corpus: BM25's idf, above 0 also for a word that every document holds. */
function rarityOf(corpus: BM25Corpus, term: string): number {
  const df = corpus.df.get(term) ?? 0;
  return Math.log((corpus.N - df + 0.5) / (df + 0.5) + 1);
}

/** Per document, the share of the question's real words it holds, by rarity (0 to 1); filler words only give 1. */
export function rareWordCover(
  corpus: BM25Corpus,
  queryTerms: string[],
): (docIdx: number) => number {
  const real = queryTerms.filter((term) => !CONFLICT_STOPWORDS.has(term));
  const words = real.map((term) => ({ term, rarity: rarityOf(corpus, term) }));
  const all = words.reduce((sum, word) => sum + word.rarity, 0);
  return (docIdx) => {
    if (words.length === 0) return 1;
    const doc = corpus.docs[docIdx];
    return (
      words.reduce((sum, word) => (doc.includes(word.term) ? sum + word.rarity : sum), 0) / all
    );
  };
}

export function bm25Score(corpus: BM25Corpus, docIdx: number, queryTerms: string[]): number {
  const doc = corpus.docs[docIdx];
  const docLen = doc.length;
  let score = 0;

  const tf = new Map<string, number>();
  for (const t of doc) tf.set(t, (tf.get(t) ?? 0) + 1);

  for (const term of queryTerms) {
    const f = tf.get(term) ?? 0;
    if (f === 0) continue;

    const idf = rarityOf(corpus, term);
    const numerator = f * (BM25_K1 + 1);
    const denominator = f + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / corpus.avgLen));
    score += idf * (numerator / denominator);
  }

  return score;
}

/** Query terms that appear in the entry's indexed text, in query order. */
export function matchedQueryTerms(queryTerms: Iterable<string>, entry: MemoryEntry): string[] {
  const docTerms = new Set(indexTokenize(entryText(entry)));
  const matched: string[] = [];
  for (const t of queryTerms) if (docTerms.has(t)) matched.push(t);
  return matched;
}
