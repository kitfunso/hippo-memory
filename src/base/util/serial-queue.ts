// One in-process turn at a time per key, so independent owners never wait on each other.
import { errorFields, errorMessage, log } from './log.js';

const FAILED_HOLDS_KEPT = 4096;

/** Runs jobs one after another per key; a key with nothing waiting is forgotten unless its last
 * hold failed, and only the newest FAILED_HOLDS_KEPT failed holds are kept. */
export class SerialQueues<K> {
  private readonly tails = new Map<K, Promise<void>>();
  private readonly failedHolds = new Set<K>();

  private holdFailed(key: K): void {
    this.failedHolds.delete(key);
    this.failedHolds.add(key);
    for (const oldest of this.failedHolds) {
      if (this.failedHolds.size <= FAILED_HOLDS_KEPT) break;
      this.failedHolds.delete(oldest);
    }
  }

  /** `holdUntil` keeps the key's next job waiting past this one's answer until the promise it
   * returns settles. False or a rejection there passes each later job of the key `true` until a
   * later hold resolves true; undefined changes nothing. */
  async run<T>(
    key: K,
    job: (lastHoldFailed: boolean) => Promise<T>,
    holdUntil?: () => Promise<boolean | undefined>,
  ): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, tail);
    await previous;
    const lastHoldFailed = this.failedHolds.has(key);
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
              if (held === false) this.holdFailed(key);
              if (held === true) this.failedHolds.delete(key);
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
