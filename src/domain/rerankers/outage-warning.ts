// One way for a reranker to report that it stopped working, without a line per recall.
import { MINUTE_MS } from '../../base/util/time.js';
import { wallMs } from '../../base/util/deadline.js';
import { log, type LogFields } from '../../base/util/log.js';

const REPEAT_MS = 5 * MINUTE_MS;

/** What a failed call reports beside its reason. */
export interface OutageDetail {
  /** The error's class and stack, for the warning line. */
  readonly fields?: LogFields | undefined;
  /** The request's abort signal; once it fired, the client hung up and the reranker did not
   * fail. */
  readonly signal?: AbortSignal | undefined;
}

export interface OutageWarning {
  failed(reason: string, detail?: OutageDetail): void;
  answered(): void;
}

/** Warns when `name` starts failing, at most every five minutes while it keeps failing, and once
 * when it answers again. `fallback` says what recall does meanwhile. */
export function createOutageWarning(name: string, fallback: string): OutageWarning {
  let failures = 0;
  let unreported = 0;
  let warnedAt = 0;
  return {
    failed(reason: string, { fields, signal }: OutageDetail = {}): void {
      if (signal?.aborted) return;
      failures++;
      if (failures > 1 && wallMs() - warnedAt < REPEAT_MS) {
        unreported++;
        return;
      }
      const skipped =
        unreported > 0 ? ` ${unreported} more calls failed since the last warning.` : '';
      const repeat = `While it fails this repeats at most every ${REPEAT_MS / MINUTE_MS} minutes.`;
      log.warn(
        `${name} reranker unavailable (${reason}); ${fallback}.${skipped} ${repeat}`,
        fields,
      );
      warnedAt = wallMs();
      unreported = 0;
    },
    answered(): void {
      if (failures === 0) return;
      // At warn so it shows at the default level, next to the outage line it closes.
      log.warn(
        `${name} reranker is answering again after ${failures} failed ${failures === 1 ? 'call' : 'calls'}.`,
      );
      failures = 0;
      unreported = 0;
    },
  };
}
