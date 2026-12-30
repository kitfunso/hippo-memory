// The `hippo eval` verb; main() loads it lazily from the command table.

import * as path from 'node:path';
import * as fs from 'node:fs';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { memoryList } from '../../api/memories/memories.js';
import { cliConfig, cliApiContext, cliFolder, cliInfra } from './api-context.js';
import { PRODUCTION_SWITCHES } from '../../base/memory/eval-switches.js';
import { isInitialized } from '../../host/project-identity.js';
import { vectorSourceOf } from '../../domain/search/hybrid.js';
import { defaultStore } from '../open-store.js';
import {
  bootstrapCorpus,
  compareSummaries,
  runEval,
  type EvalCase,
  type EvalComparison,
  type EvalSummary,
} from '../../domain/eval/eval.js';
import {
  detectRegressions,
  formatResult,
  resultToBaseline,
  runFeatureEval,
  type EvalBaseline,
} from '../../domain/eval/eval-suite.js';
import { PACKAGE_VERSION } from '../../base/util/version.js';
import { printError } from './output.js';
import { requireInit } from './shared.js';
import { fmt } from './print.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  fractionFlag,
  numberFlag,
  stringFlagOrExit,
} from './flag-values.js';
import { errorCode, errorMessage } from '../../base/util/log.js';
import {
  isJsonNumber,
  isJsonObject,
  isJsonString,
  parseJson,
  type JsonValue,
} from '../../base/util/json.js';
import { CliExit, fail } from './exit.js';
import { DEFAULT_BOOTSTRAP_CASES } from './flag-defaults.js';
import { cliGlobalRoot } from './cli-global.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';

const HIT_TOP_K = 10;
const MAX_FAILING_SHOWN = 10;
const TOP_IDS_SHOWN = 3;
const MAX_MISSED_SHOWN = 4;
const QUERY_PREVIEW_CHARS = 60;
const MAX_DELTAS_SHOWN = 5;

/** Runs `hippo eval`: --bootstrap writes a corpus, --suite runs the built-in feature eval, else
 * it scores a corpus file. */
async function evaluateCorpus(
  hippoRoot: string,
  tenantId: string,
  corpusPath: string | null,
  flags: CliFlags,
): Promise<void> {
  const asJson = boolFlag(flags, 'json');
  const minMrr = numberFlag(flags, 'min-mrr') ?? null;
  const comparePath = stringFlagOrExit(flags, 'compare') || null;

  // Suite mode doesn't need an initialized store
  if (!boolFlag(flags, 'suite')) requireInit(hippoRoot);

  const entries = boolFlag(flags, 'suite')
    ? []
    : await memoryList(cliApiContext(hippoRoot, tenantId), { everyTenant: true });

  if (boolFlag(flags, 'bootstrap')) {
    writeBootstrapCorpus(entries, flags);
    return;
  }

  if (boolFlag(flags, 'suite')) {
    await runEvalSuite(hippoRoot, flags, asJson, minMrr);
    return;
  }

  const summary = await runCorpusEval(hippoRoot, corpusPath, entries, flags);

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printEvalSummary(summary, boolFlag(flags, 'show-cases'));
  }

  failBelowMinMrr(summary.meanMrr, minMrr);

  if (comparePath) printEvalCompare(summary, comparePath, asJson);
}

function failBelowMinMrr(mrr: number, minMrr: number | null): void {
  if (minMrr !== null && mrr < minMrr) fail(`MRR ${fmt(mrr, 4)} below threshold ${minMrr}`);
}

async function runCorpusEval(
  hippoRoot: string,
  corpusPath: string | null,
  entries: MemoryEntry[],
  flags: CliFlags,
): Promise<EvalSummary> {
  const cases = readCorpus(corpusPath);
  const globalRoot = cliGlobalRoot();
  const localBump = boolFlag(flags, 'equal-sources')
    ? 1.0
    : (numberFlag(flags, 'local-bump') ?? cliConfig(hippoRoot).search.localBump);

  const infra = cliInfra();
  return runEval(cases, entries, {
    stores: isInitialized(globalRoot)
      ? {
          local: cliFolder(hippoRoot),
          global: cliFolder(globalRoot),
          embedderFor: infra.embedderFor,
        }
      : undefined,
    source: vectorSourceOf({
      store: defaultStore(hippoRoot, { globalRoot }),
      config: cliConfig(hippoRoot),
      onHippoDb: true,
      embedderFor: infra.embedderFor,
    }),
    mmr: !boolFlag(flags, 'no-mmr'),
    mmrLambda: fractionFlag(flags, 'mmr-lambda'),
    embeddingWeight: fractionFlag(flags, 'embedding-weight'),
    localBump,
    runtime: cliConfig(hippoRoot).runtime,
    cwd: infra.machine.cwd,
    switches: infra.evalSwitches ?? PRODUCTION_SWITCHES,
    now: infra.clock(),
  });
}

/** Bootstrap mode: emit a synthetic corpus built from the store's own memories. */
function writeBootstrapCorpus(entries: MemoryEntry[], flags: CliFlags): void {
  const outPath = stringFlagOrExit(flags, 'out') || null;
  const max = numberFlag(flags, 'max-cases') ?? DEFAULT_BOOTSTRAP_CASES;
  const corpus = bootstrapCorpus(entries, max);
  const payload = JSON.stringify({ cases: corpus }, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, payload, 'utf8');
    console.log(`Wrote ${corpus.length} bootstrap cases to ${outPath}`);
  } else {
    console.log(payload);
  }
}

type BaselineMetrics = EvalBaseline['overall'];

function isBaselineMetrics(value: JsonValue | undefined): value is BaselineMetrics {
  return (
    isJsonObject(value) &&
    isJsonNumber(value['mrr']) &&
    isJsonNumber(value['recallAt5']) &&
    isJsonNumber(value['ndcgAt5'])
  );
}

/** The baseline file's contents as an EvalBaseline, or null when the shape is wrong. */
export function parseEvalBaseline(value: JsonValue): EvalBaseline | null {
  if (
    !isJsonObject(value) ||
    !isJsonString(value['version']) ||
    !isJsonString(value['timestamp'])
  ) {
    return null;
  }
  const { features, overall } = value;
  if (
    !isJsonObject(features) ||
    !Object.values(features).every(isBaselineMetrics) ||
    !isBaselineMetrics(overall)
  ) {
    return null;
  }
  // SAFETY: every present feature entry is checked above; detectRegressions skips a category the
  // file lacks.
  return {
    version: value['version'],
    timestamp: value['timestamp'],
    features: features as EvalBaseline['features'],
    overall,
  };
}

/** Suite mode: run the built-in feature eval (no corpus file needed, no init needed). */
async function runEvalSuite(
  hippoRoot: string,
  flags: CliFlags,
  asJson: boolean,
  minMrr: number | null,
): Promise<void> {
  const baselinePath =
    stringFlagOrExit(flags, 'baseline') || path.join(hippoRoot, 'eval-baseline.json');
  const baseline = loadEvalBaseline(baselinePath);

  const infra = cliInfra();
  const result = await runFeatureEval(
    PACKAGE_VERSION,
    infra.evalSwitches ?? PRODUCTION_SWITCHES,
    infra.clock(),
  );

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatResult(result, baseline));
  }

  if (boolFlag(flags, 'save-baseline')) {
    const newBaseline = resultToBaseline(result);
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, JSON.stringify(newBaseline, null, 2), 'utf8');
    (asJson ? printError : console.log)(`\nBaseline saved to ${baselinePath}`);
  }

  if (baseline) {
    const report = detectRegressions(baseline, result);
    if (report.verdict === 'REGRESSION') throw new CliExit(1);
  }
  failBelowMinMrr(result.overall.mrr, minMrr);
}

function loadEvalBaseline(baselinePath: string): EvalBaseline | undefined {
  let parsed: JsonValue | undefined;
  try {
    parsed = parseJson(fs.readFileSync(baselinePath, 'utf8'));
  } catch (err) {
    // No baseline file is a first run and says nothing; a file that is there and cannot be used
    // warns.
    if (errorCode(err) !== 'ENOENT') {
      printError(`Warning: eval baseline ${baselinePath} is unreadable; running without it.`);
    }
  }
  if (parsed === undefined) return undefined;
  return (
    parseEvalBaseline(parsed) ??
    fail(
      `Eval baseline ${baselinePath} is not a baseline file (version, timestamp, features, overall).`,
    )
  );
}

/** Loads the corpus file, exiting with the usage line or the read error when there is none to
 * score. */
function readCorpus(corpusPath: string | null): EvalCase[] {
  if (!corpusPath) {
    fail(
      'Usage: hippo eval <corpus.json>  OR  hippo eval --suite [--save-baseline]  OR  hippo eval --bootstrap',
    );
  }

  if (!fs.existsSync(corpusPath)) {
    fail(`Corpus file not found: ${corpusPath}`);
  }

  try {
    const raw = parseJson(fs.readFileSync(corpusPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : isJsonObject(raw) ? raw.cases : undefined;
    if (!Array.isArray(list)) throw new Error('Corpus JSON must be an array or { cases: [...] }');
    return list.map((c, i) => readCorpusCase(c, i));
  } catch (err) {
    fail(`Failed to read corpus ${corpusPath}: ${errorMessage(err)}`);
  }
}

function readCorpusCase(c: JsonValue | undefined, index: number): EvalCase {
  const rec = isJsonObject(c) ? c : {};
  const missing = (field: string): Error => new Error(`case ${index} is missing "${field}"`);
  const { id, query, expectedIds } = rec;
  if (!isJsonString(id)) throw missing('id (string)');
  if (!isJsonString(query)) throw missing('query (string)');
  if (!Array.isArray(expectedIds) || !expectedIds.every((x) => isJsonString(x))) {
    throw missing('expectedIds (array of strings)');
  }
  const description = isJsonString(rec.description) ? { description: rec.description } : {};
  return { id, query, expectedIds: expectedIds.filter((x) => isJsonString(x)), ...description };
}

const BASELINE_MEANS = ['meanMrr', 'meanRecallAt5', 'meanRecallAt10', 'meanNdcgAt10'] as const;

function readBaseline(text: string): EvalSummary {
  const raw = parseJson(text);
  const rec = isJsonObject(raw) ? raw : {};
  for (const key of BASELINE_MEANS) {
    if (!isJsonNumber(rec[key])) throw new Error(`missing "${key}" (number)`);
  }
  const cases = rec.cases;
  if (!Array.isArray(cases)) throw new Error('missing "cases" (array)');
  cases.forEach((c, i) => {
    const row = isJsonObject(c) ? c : {};
    const inner = isJsonObject(row.case) ? row.case : {};
    if (!isJsonString(inner.id) || !isJsonString(inner.query) || !isJsonNumber(row.mrr)) {
      throw new Error(`cases[${i}] is missing "case.id", "case.query" or "mrr"`);
    }
  });
  // Parsed again as the full summary: the checks above cover every field compareSummaries reads.
  const summary: EvalSummary = JSON.parse(text);
  return summary;
}

function printEvalSummary(summary: EvalSummary, showCases: boolean): void {
  console.log(`Eval: ${summary.cases.length} cases, ${summary.durationMs}ms`);
  console.log();
  console.log(`MRR:          ${fmt(summary.meanMrr, 4)}`);
  console.log(`Recall@5:     ${fmt(summary.meanRecallAt5, 4)}`);
  console.log(`Recall@10:    ${fmt(summary.meanRecallAt10, 4)}`);
  console.log(`NDCG@10:      ${fmt(summary.meanNdcgAt10, 4)}`);

  if (showCases) {
    console.log();
    console.log('Case details:');
    for (const c of summary.cases) {
      const exp = c.case.expectedIds.length;
      const expectedSet = new Set(c.case.expectedIds);
      const hitTop10 = c.returnedIds.slice(0, HIT_TOP_K).filter((id) => expectedSet.has(id));
      const missed = c.case.expectedIds.filter(
        (id) => !c.returnedIds.slice(0, HIT_TOP_K).includes(id),
      );
      console.log();
      console.log(
        `[${c.case.id}] R@10=${fmt(c.recallAt10, 2)}  MRR=${fmt(c.mrr, 2)}  expected=${exp}  hit=${hitTop10.length}`,
      );
      console.log(`  query: ${c.case.query}`);
      console.log(`  top 3: ${c.returnedIds.slice(0, TOP_IDS_SHOWN).join(', ') || '(none)'}`);
      if (missed.length > 0) {
        const shown = missed.slice(0, MAX_MISSED_SHOWN);
        const more = missed.length > shown.length ? ` +${missed.length - shown.length} more` : '';
        console.log(`  missed: ${shown.join(', ')}${more}`);
      }
    }
  }

  console.log();
  const failing = summary.cases.filter((c) => c.mrr === 0);
  if (failing.length > 0) {
    console.log(`${failing.length} case(s) returned zero relevant results:`);
    for (const f of failing.slice(0, MAX_FAILING_SHOWN)) {
      console.log(`  [${f.case.id}] "${truncateCodePointSafe(f.case.query, QUERY_PREVIEW_CHARS)}"`);
    }
    if (failing.length > 10) console.log(`  ...and ${failing.length - 10} more`);
  }
}

function readCompareBaseline(comparePath: string): EvalSummary {
  if (!fs.existsSync(comparePath)) {
    fail(`Baseline file not found: ${comparePath}`);
  }
  try {
    return readBaseline(fs.readFileSync(comparePath, 'utf8'));
  } catch (err) {
    fail(`Failed to parse baseline ${comparePath}: ${errorMessage(err)}`);
  }
}

function printEvalCompare(summary: EvalSummary, comparePath: string, asJson: boolean): void {
  const cmp = compareSummaries(readCompareBaseline(comparePath), summary);

  if (asJson) {
    // The main JSON output already emitted; append comparison to stderr so both can be captured
    // independently.
    printError(JSON.stringify({ compare: cmp }, null, 2));
    return;
  }
  console.log();
  console.log('Compare vs baseline:');
  const sign = (d: number): string => (d >= 0 ? '+' : '') + fmt(d, 4);
  console.log(`  MRR:        ${sign(cmp.aggregate.mrr)}`);
  console.log(`  Recall@5:   ${sign(cmp.aggregate.recallAt5)}`);
  console.log(`  Recall@10:  ${sign(cmp.aggregate.recallAt10)}`);
  console.log(`  NDCG@10:    ${sign(cmp.aggregate.ndcgAt10)}`);
  console.log();
  console.log(
    `  improved: ${cmp.improved.length}   regressed: ${cmp.regressed.length}   unchanged: ${cmp.unchanged}`,
  );
  if (cmp.onlyInBaseline.length > 0) {
    console.log(`  only in baseline: ${cmp.onlyInBaseline.length}`);
  }
  if (cmp.onlyInCurrent.length > 0) console.log(`  only in current:  ${cmp.onlyInCurrent.length}`);
  printCompareDeltas(cmp);
}

function printCompareDeltas(cmp: EvalComparison): void {
  const showPerCase = cmp.improved.length + cmp.regressed.length > 0;
  if (showPerCase) {
    for (const d of cmp.improved.slice(0, MAX_DELTAS_SHOWN)) {
      const delta = d.ndcgAfter - d.ndcgBefore;
      console.log(
        `  + [${d.id}] NDCG ${fmt(d.ndcgBefore, 2)} -> ${fmt(d.ndcgAfter, 2)} (+${fmt(delta, 3)})`,
      );
    }
    for (const d of cmp.regressed.slice(0, MAX_DELTAS_SHOWN)) {
      const delta = d.ndcgAfter - d.ndcgBefore;
      console.log(
        `  - [${d.id}] NDCG ${fmt(d.ndcgBefore, 2)} -> ${fmt(d.ndcgAfter, 2)} (${fmt(delta, 3)})`,
      );
    }
  }
}

export async function handleEval({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const corpusPath = args[0] ? String(args[0]) : null;
  await evaluateCorpus(hippoRoot, tenantId, corpusPath, flags);
}
