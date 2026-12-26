// The stats of one class's closed predictions.

import type { PredictionBaserate } from '../../base/ports/store/types.js';
import { plural } from '../../base/util/format.js';
import { median } from '../../base/util/stats.js';

/** One closed prediction as the baserate reads it: both values set. */
export interface ClosedEstimate {
  readonly estimate: number;
  readonly actual: number;
}

function emptyBaserate(classTag: string): PredictionBaserate {
  const nulls = {
    meanEstimate: null,
    meanActual: null,
    meanRatio: null,
    p50Ratio: null,
    mae: null,
  };
  return { classTag, nClosed: 0, nRatioEligible: 0, summary: '', ...nulls };
}

/** A class's stats over its closed rows, summed in the order given. Every store computes them
 * here, so no two can disagree on the arithmetic. */
export function predictionBaserateOf(
  classTag: string,
  rows: readonly ClosedEstimate[],
): PredictionBaserate {
  const nClosed = rows.length;
  if (nClosed === 0) return emptyBaserate(classTag);
  const ratios = rows.filter((r) => r.estimate > 0).map((r) => r.actual / r.estimate);
  const nRatioEligible = ratios.length;
  const mae = rows.reduce((s, r) => s + Math.abs(r.actual - r.estimate), 0) / nClosed;
  const meanRatio = nRatioEligible > 0 ? ratios.reduce((s, x) => s + x, 0) / nRatioEligible : null;
  const ratioPart =
    meanRatio !== null
      ? `averaged ${meanRatio.toFixed(2)}x actual`
      : 'no ratio-eligible rows (all estimates were 0)';
  return {
    classTag,
    nClosed,
    nRatioEligible,
    meanEstimate: rows.reduce((s, r) => s + r.estimate, 0) / nClosed,
    meanActual: rows.reduce((s, r) => s + r.actual, 0) / nClosed,
    meanRatio,
    p50Ratio: nRatioEligible > 0 ? median(ratios) : null,
    mae,
    summary: `Last ${plural(nClosed, 'estimate')} in class ${classTag} ${ratioPart} (MAE ${mae.toFixed(2)}).`,
  };
}
