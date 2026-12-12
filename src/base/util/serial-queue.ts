// One in-process turn at a time per key, so independent owners never wait on each other.
import { errorFields, errorMessage, log } from './log.js';

const FAILED_HOLDS_KEPT = 4096;

/** Runs jobs one after another per key; a key with nothing waiting is forgotten once its last
 * hold held, and only the newest FAILED_HOLDS_KEPT failed holds are kept. */
export class SerialQueues<K> {
  private readonly tails = new Map<K, Promise<void>>();
  private readonly failedHolds = new Set<K>();

  private holdFailed(key: K): void {
    this.failedHolds.add(key);
    for (const oldest of this.failedHolds) {
      if (this.failedHolds.size <= FAILED_HOLDS_KEPT) break;
      this.failedHolds.delete(oldest);
    }
  }

  /** `holdUntil` keeps the key's next job waiting past this one's answer until the promise it
   * returns settles; false or a rejection there passes the next job `true`. */
  async run<T>(
    key: K,
    job: (lastHoldFailed: boolean) => Promise<T>,
    holdUntil?: () => Promise<boolean>,
  ): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, tail);
    await previous;
    const lastHoldFailed = this.failedHolds.delete(key);
    const done = (): void => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
      release();
    };
    try {
      return await job(lastHoldFailed);
    } finally {
      if (holdUntil === undefined) done();
      else {
        holdUntil()
          .then(
            (held) => {
              if (!held) this.holdFailed(key);
            },
            (err) => {
              this.holdFailed(key);
              log.error(`a queued turn's hold failed: ${errorMessage(err)}`, errorFields(err));
            },
          )
          .finally(done);
      }
    }
  }
}
