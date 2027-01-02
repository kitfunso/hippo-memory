import {
  MemoryEntry,
  EXTRACTED_TAG,
  DAG_LEVEL,
  Layer,
  EmotionalValence,
  createMemory,
} from '../../base/memory/entry.js';
import type { StoreWith } from '../../base/ports/store.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import { redactSecretsStrict } from '../../base/util/secret-detect.js';
import {
  describeLlmFailure,
  llmFailureFields,
  type Llm,
  type LlmFailure,
} from '../../base/ports/llm.js';
import { neverAutoShareTags } from '../sharing/share.js';
import { untrustedMarks } from '../trust/instruction-detect.js';
import { log } from '../../base/util/log.js';
import {
  isJsonObject,
  isJsonString,
  tryParseJsonList,
  type JsonValue,
} from '../../base/util/json.js';
import { certainDefect } from '../../base/memory/memory-quality.js';
import { savedAt } from '../../base/memory/saved-day.js';

export interface ExtractedFact {
  content: string;
  tags: string[];
  valence: EmotionalValence;
}

export interface ExtractOptions {
  llm: Llm;
  model?: string;
  /**
   * Told why a call produced nothing, so callers can surface it instead of guessing; `failure` is
   * set when the model call itself failed. Without it each failure logs a warn with its error
   * fields.
   */
  onError?: (msg: string, failure?: LlmFailure) => void;
  /** The request's abort signal; the model call stops when it fires. */
  signal?: AbortSignal;
}

const EXTRACTION_PROMPT =
  `You are extracting factual statements from a conversation or memory entry. ` +
  `Extract 1-8 standalone factual statements that would be useful to remember later.

Rules:
- Each fact must be a complete, standalone sentence
- Include the speaker's name in every fact (e.g. "Alice prefers..." not "She prefers...")
- Preserve specific details: names, numbers, dates, paths, IDs
- Return a JSON array of objects with: content (string), tags (array of "speaker:X" and "topic:Y" strings), ` +
  `valence ("neutral", "positive", "negative", or "critical")
- Return an empty array [] for small talk with no extractable facts
- Output ONLY the JSON array, no preamble or explanation

Input text:
`;

// Output budget for one extraction reply.
const EXTRACTION_MAX_TOKENS = 1200;

// The whole reply, bare or in a code fence: prose that only names `[]` is not an empty answer.
const EMPTY_LIST = /^\s*(?:```\w*\s*)?\[\s*\]\s*(?:```\s*)?$/;

/** What one extraction call produced. */
export interface ExtractOutcome {
  facts: ExtractedFact[];
  /** True only when the reply was a JSON array with no element: the model found nothing to
   * keep. An empty or unparseable reply, a non-array and an array of unusable items are false. */
  emptyArray: boolean;
}

/** The facts the model extracts from `text`; none when the call or the parse fails. */
export async function extractFacts(text: string, opts: ExtractOptions): Promise<ExtractedFact[]> {
  return (await extractFactsOutcome(text, opts)).facts;
}

/** The facts the model extracts from `text`, and whether it answered an empty array. */
export async function extractFactsOutcome(
  text: string,
  opts: ExtractOptions,
): Promise<ExtractOutcome> {
  const reply = await opts.llm.send({
    model: opts.model,
    maxTokens: EXTRACTION_MAX_TOKENS,
    prompt: EXTRACTION_PROMPT + redactSecretsStrict(text),
    signal: opts.signal,
  });
  if (!reply.ok) {
    const msg = describeLlmFailure(reply.failure);
    if (opts.onError) opts.onError(msg, reply.failure);
    else log.warn(`fact extraction failed: ${msg}`, llmFailureFields(reply.failure));
    return { facts: [], emptyArray: false };
  }

  const parsed = tryParseJsonList(reply.text);
  const emptyArray = EMPTY_LIST.test(reply.text);
  if (parsed === undefined || (parsed.length === 0 && !emptyArray)) {
    // The reply can hold memory text, so only a fixed text leaves.
    const msg = 'unparseable response: the reply is not a JSON array';
    if (opts.onError) opts.onError(msg);
    else log.warn(`fact extraction failed: ${msg}`);
    return { facts: [], emptyArray: false };
  }
  return { facts: parseExtractedFacts(parsed), emptyArray };
}

function parseExtractedFacts(parsed: readonly JsonValue[]): ExtractedFact[] {
  const validValences = new Set<string>(['neutral', 'positive', 'negative', 'critical']);
  const facts: ExtractedFact[] = [];

  for (const item of parsed) {
    if (facts.length >= 8) break;
    if (!isJsonObject(item) || !isJsonString(item.content) || item.content.length < 3) {
      continue;
    }

    const itemTags = item.tags;
    const tags = Array.isArray(itemTags) ? itemTags.filter((t) => isJsonString(t)) : [];
    // SAFETY: the isJsonString + validValences.has guard below confirms item.valence is one of the
    // four literal strings of EmotionalValence.
    const valence: EmotionalValence =
      isJsonString(item.valence) && validValences.has(item.valence)
        ? (item.valence as EmotionalValence)
        : 'neutral';

    facts.push({ content: item.content, tags, valence });
  }

  return facts;
}

const INHERITABLE_PREFIXES = ['conv:', 'session:', 'scope:', 'path:'];

export interface StoreExtractedFactsOptions {
  readonly source: MemoryEntry;
  readonly facts: ExtractedFact[];
  readonly baseHalfLifeDays: number;
  readonly now: Date;
}

export async function storeExtractedFacts(
  store: StoreWith<'learning'>,
  { source, facts, baseHalfLifeDays, now }: StoreExtractedFactsOptions,
): Promise<MemoryEntry[]> {
  // The model call takes seconds: a source forgotten meanwhile must not come back as facts.
  if ((await store.entriesByIds([source.id], source.tenantId)).length === 0) return [];

  const inheritedTags = [
    ...source.tags.filter((t) => INHERITABLE_PREFIXES.some((p) => t.startsWith(p))),
    ...neverAutoShareTags([source]),
    ...untrustedMarks([source]),
  ];

  const entries: MemoryEntry[] = [];
  let rejected = 0;

  for (const fact of facts) {
    const defect = certainDefect(fact.content);
    if (defect !== null) {
      log.warn(`storeExtractedFacts: skipped automatic quality defect (${defect})`);
      continue;
    }
    const entry = buildExtractedEntry(fact, source, inheritedTags, { baseHalfLifeDays, now });

    // A refusal is per-VALUE: one rejected fact must not drop the rest of the batch; writeEntry
    // already audited it (reject_refusal), so skip and count.
    try {
      await store.entryWrites.writeEntry({ entry, actor: CLI_ACTOR });
    } catch (err) {
      if (err instanceof RejectedValueError) {
        rejected++;
        continue;
      }
      throw err;
    }
    entries.push(entry);
  }

  if (rejected > 0) {
    log.warn(`storeExtractedFacts: skipped ${rejected} rejected value(s)`);
  }

  return entries;
}

function buildExtractedEntry(
  fact: ExtractedFact,
  source: MemoryEntry,
  inheritedTags: string[],
  { baseHalfLifeDays, now }: { readonly baseHalfLifeDays: number; readonly now: Date },
): MemoryEntry {
  const tags = [EXTRACTED_TAG, ...inheritedTags, ...fact.tags];
  return {
    ...createMemory(
      fact.content,
      {
        layer: Layer.Semantic,
        tags,
        emotionalValence: fact.valence,
        confidence: 'inferred',
        source: source.source,
        sourceSessionId: source.sourceSessionId,
        extractedFrom: source.id,
        dagLevel: DAG_LEVEL.extracted,
        scope: source.scope,
        // Without it createMemory stamps 'default', and extracted facts leave the tenant of the
        // episodic memory they were extracted from.
        tenantId: source.tenantId,
        baseHalfLifeDays,
      },
      now,
    ),
    originProject: source.originProject,
    earliestAt: savedAt(source),
  };
}
