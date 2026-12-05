#!/usr/bin/env node
/**
 * LC2-E1 — usage simulation: seeded recall+outcome rounds per store.
 *
 * Protocol (pre-reg, pinned in config.mjs): SIM_ROUNDS fixed rounds per
 * store, query = a seeded-uniform-sampled turn from the STORE'S OWN
 * sessions (never the eval question text — the leakage rule), top-K via
 * hippo's real hybridSearch, retrieval strengthening via the real
 * markRetrieved + writeEntry (byte-identical to what cmdRecall/getContext
 * persist), outcome via the real applyOutcome + writeEntry applied to the
 * SAME round's just-recalled ids (the "outcomeForLastRecall"-style coupling:
 * outcome always targets the immediately-preceding recall's result set,
 * never an unrelated id list).
 *
 * Anti-oracle: query sampling is deliberately NOT biased toward gold/
 * evidence turns — a gold-biased simulator would manufacture retrieval_count
 * as a circular gold proxy. Grep proof (leakage rule): this file never reads
 * `question.question` or `question.answer`; it only ever touches
 * `entry.content` loaded back from the store.
 *
 * Clock convention: ALL rounds run under HIPPO_FAKE_NOW = question_date
 * (set once for the whole store, not per round).
 *
 * Cross-ingest determinism (codex review fix round, 2026-08-09 P1 fix):
 * memory ids are crypto.randomUUID() (real production path — see ingest.mjs)
 * and therefore DIFFERENT on every ingest of the same dataset+seed. The
 * previous version sorted entries by `.id` and indexed that order with the
 * seeded PRNG, so the SAME rand() draw picked a DIFFERENT logical turn on
 * every re-ingest — reproducible only WITHIN one ingest, not across
 * re-ingests of identical data. Fix: the PRNG samples a position in
 * meta.json's `turns` list ({sessionIndex, turnIdx, memoryId}, written by
 * ingest.mjs in dataset-fixed order — see its header), a key that is
 * IDENTICAL across re-ingests; THIS ingest's current memoryId for that
 * logical turn is resolved via that same list, and the entry's content is
 * read fresh from the store. Effect: same seed + same dataset -> same
 * sequence of logical (sessionIndex, turnIdx) queries, every re-ingest.
 * The seed itself also now reaches this RNG (previously hardcoded 'simulate'
 * with no seed mixed in — a --seed override had zero effect on simulation).
 *
 * Equal-content tie-break override (codex confirmation-pass P1 fix,
 * structural closure): the round-3 fix above (provenance-keyed query
 * sampling + provenance-keyed store ordering) still left ONE id-dependent
 * path — hybridSearch's OWN internal ranking falls back to `entry.id`
 * whenever two candidates have IDENTICAL content (src/base/rank/compare.ts
 * compareEntryIdentity: content primary, id secondary). This is not a rare
 * edge case: codex measured 267/500 real questions contain duplicate turn
 * text, and reproduced a real membership divergence (re-ingesting
 * gpt4_6dc9b45b twice at seed 42 changed top-K in rounds 4 and 28). Fixing
 * hybridSearch itself is out of scope (src/, off-limits) and wrong anyway —
 * production's id-based tie-break is intentional there. Fix, at the single
 * point this file consumes hybridSearch's output (the `results` array,
 * BEFORE the `.slice(0, topK)` that decides membership): stable re-sort the
 * FULL result list by (score DESC, sessionIndex ASC, turnIdx ASC) via the
 * provenance map. This overrides ANY upstream tie order — id-based or
 * otherwise — with a provenance-based one before selection ever happens, so
 * no production tie-break, now or in any future hybridSearch change, can
 * reach this harness's top-K membership. See `stableReorderByProvenance`.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyOutcome } from '../../dist/entry/memory.js';
import { loadAllEntriesIn, readEntryIn, writeEntryIn } from '../../dist/store/sqlite/fixtures.js';
import { storeFilesOf } from '../../dist/store/sqlite/runtime/handles.js';
import { hippoHomeDir } from '../../dist/host/agent-homes.js';
import { hybridSearch } from '../../dist/entry/eval-scripts.js';
import { buildCorpus } from '../../dist/domain/search/bm25.js';
import { markRetrieved } from '../../dist/entry/memory.js';
import { withSharedStoreHandles } from '../../dist/db/index.js';
import { CONFIG } from './config.mjs';
import { rngFor, pickUniform, setFakeNow, clearFakeNow, hippoRootFor, metaPathFor, questionDir, readJson, writeJsonl, loadDataset } from './common.mjs';

/** Entries sorted by (sessionIndex, turnIdx) via the provenance map — a
 *  stable, dataset-derived positional order (NOT `.id`, which is random per
 *  ingest) so a preparedCorpus built once stays valid across every round
 *  (content/tags never change post-ingest, only the fields
 *  markRetrieved/applyOutcome touch do), and so this order is reproducible
 *  across re-ingests of the same dataset+seed. */
function loadSortedByProvenance(files, provenanceByMemoryId) {
  return loadAllEntriesIn(files).sort((a, b) => {
    const pa = provenanceByMemoryId.get(a.id);
    const pb = provenanceByMemoryId.get(b.id);
    if (!pa || !pb) {
      throw new Error(`loadSortedByProvenance: entry ${!pa ? a.id : b.id} missing from provenance map (drift)`);
    }
    return pa.sessionIndex - pb.sessionIndex || pa.turnIdx - pb.turnIdx;
  });
}

/**
 * THE single point every hybridSearch result list is consumed in this file
 * MUST route through this before any `.slice(0, topK)` — see the file
 * header's "Equal-content tie-break override" note. Stable re-sort by
 * (score DESC, sessionIndex ASC, turnIdx ASC) via the provenance map, so
 * top-K membership is decided by a provenance-based order, never by
 * whatever tie-break hybridSearch's own internal sort applied (content
 * primary, `entry.id` secondary — id is crypto-random per ingest).
 * memory_id is intentionally NOT a fallback key here (unlike evaluate.mjs's
 * keep-budget sort): every entry in a store has a UNIQUE (sessionIndex,
 * turnIdx), so this comparator is already a total order — a residual tie
 * would mean two DIFFERENT memory_ids map to the SAME provenance key, i.e.
 * provenance corruption, which the missing-entry throw below already guards.
 */
function stableReorderByProvenance(results, provenanceByMemoryId) {
  return results.slice().sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const pa = provenanceByMemoryId.get(a.entry.id);
    const pb = provenanceByMemoryId.get(b.entry.id);
    if (!pa || !pb) {
      throw new Error(`stableReorderByProvenance: result ${!pa ? a.entry.id : b.entry.id} missing from provenance map (drift)`);
    }
    return pa.sessionIndex - pb.sessionIndex || pa.turnIdx - pb.turnIdx;
  });
}

/**
 * Run the usage simulation against an already-ingested store.
 * @param {string} questionId
 * @param {string} questionDateIso  the clock to simulate at — callers MUST
 *   pass meta.tEval (the causal clock clamp, ingest.mjs), never the raw
 *   meta.questionDate, or memories from haystack sessions postdating the
 *   question can get negative age_days.
 * @param {{ rounds?: number, topK?: number, seed?: number, recordRounds?: boolean }} [opts]
 * @returns {Promise<{ rounds: number, roundLog: Array<object> }>}
 */
export function simulateQuestion(questionId, questionDateIso, opts = {}) {
  // One store handle for the whole run: a fresh open per read or write repeats the pragmas, migration check and mirror sweep 12 times a round.
  return withSharedStoreHandles((session) => simulateOnSharedHandle(questionId, questionDateIso, { ...opts, session }));
}

async function simulateOnSharedHandle(questionId, questionDateIso, opts) {
  const rounds = opts.rounds ?? CONFIG.SIM_ROUNDS;
  const topK = opts.topK ?? CONFIG.SIM_TOP_K;
  const seed = opts.seed ?? CONFIG.GLOBAL_SEED;
  const hippoRoot = hippoRootFor(questionId);
  const files = storeFilesOf(hippoRoot, { session: opts.session, globalRoot: hippoHomeDir() });
  const meta = readJson(metaPathFor(questionId));
  const turnsProvenance = meta.turns; // [{sessionIndex, turnIdx, memoryId}], dataset-fixed order (ingest.mjs)
  const provenanceByMemoryId = new Map(turnsProvenance.map((t) => [t.memoryId, t]));
  // Seed mixed in (previously hardcoded 'simulate', questionId — a --seed
  // override had no effect on this RNG at all).
  const rand = rngFor('simulate', String(seed), questionId);
  const roundLog = [];

  setFakeNow(questionDateIso);
  try {
    if (turnsProvenance.length === 0) {
      return { rounds: 0, roundLog: [] };
    }
    const buildEntries = loadSortedByProvenance(files, provenanceByMemoryId);
    const corpus = buildCorpus(buildEntries.map((e) => `${e.content} ${e.tags.join(' ')}`));

    for (let r = 0; r < rounds; r++) {
      // Query sampling: uniform over a STABLE (sessionIndex, turnIdx)
      // position in the dataset-derived turn list — never over entries
      // sorted by crypto-random memory_id (see file header). Resolve THIS
      // ingest's current memory_id for that same logical turn, then read
      // its content fresh from the store. Leakage rule: no access to the
      // eval question/answer text anywhere in this function.
      const picked = pickUniform(rand, turnsProvenance);
      const queryEntry = readEntryIn(files, picked.memoryId);
      if (!queryEntry) {
        throw new Error(
          `simulateQuestion: provenance drift — memory ${picked.memoryId} ` +
            `(session ${picked.sessionIndex}, turn ${picked.turnIdx}) not found in store`,
        );
      }
      const query = queryEntry.content.slice(0, CONFIG.QUERY_MAX_CHARS);

      const entriesNow = loadSortedByProvenance(files, provenanceByMemoryId);
      const results = await hybridSearch(query, entriesNow, {
        budget: CONFIG.SIM_SEARCH_BUDGET,
        minResults: topK,
        preparedCorpus: corpus,
      });
      // Structural tie-break override — see stableReorderByProvenance doc
      // comment and the file header's "Equal-content tie-break override"
      // note. MUST happen before top-K selection, not after.
      const stableResults = stableReorderByProvenance(results, provenanceByMemoryId);
      const topEntries = stableResults.slice(0, topK).map((x) => x.entry);
      const updated = markRetrieved(topEntries); // now = evalNow() (fake, question_date)
      for (const u of updated) writeEntryIn(files, u);

      const good = r % CONFIG.SIM_NEGATIVE_EVERY !== 2;
      for (const u of updated) {
        const withOutcome = applyOutcome(u, good);
        writeEntryIn(files, withOutcome);
      }

      if (opts.recordRounds) {
        roundLog.push({
          round: r,
          querySessionIndex: picked.sessionIndex,
          queryTurnIdx: picked.turnIdx,
          queryFromMemoryId: queryEntry.id,
          queryLength: query.length,
          topKIds: updated.map((u) => u.id),
          // Provenance form of topKIds — memory_id is random per ingest, so
          // cross-ingest membership comparisons must join on THIS, not
          // topKIds directly.
          topKProvenance: updated.map((u) => {
            const p = provenanceByMemoryId.get(u.id);
            return `${p.sessionIndex}:${p.turnIdx}`;
          }),
          good,
        });
      }
    }
  } finally {
    clearFakeNow();
  }

  return { rounds, roundLog };
}

// --------------------------------------------------------------------------
// CLI
// --------------------------------------------------------------------------
function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dataPath = flag('data');
  const questionId = flag('question-id');
  const seed = parseInt(flag('seed', String(CONFIG.GLOBAL_SEED)), 10);
  if (!dataPath || !questionId) {
    console.error('Usage: simulate.mjs --data <path> --question-id <id> [--seed 42] [--record-rounds]');
    process.exit(2);
  }
  const questions = loadDataset(dataPath);
  const q = questions.find((qq) => qq.question_id === questionId);
  if (!q) {
    console.error(`No question found for id ${questionId}.`);
    process.exit(1);
  }
  const meta = readJson(metaPathFor(questionId));
  const t0 = Date.now();
  // Causal clock clamp: tEval (not questionDate) — see ingest.mjs header.
  simulateQuestion(questionId, meta.tEval, { seed, recordRounds: process.argv.includes('--record-rounds') }).then(
    (r) => {
      console.log(`[simulate] ${questionId}: ${r.rounds} rounds in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      if (r.roundLog.length > 0) {
        writeJsonl(path.join(questionDir(questionId), 'rounds.jsonl'), r.roundLog);
      }
    },
  ).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
