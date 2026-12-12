// One in-process turn at a time per key, so independent owners never wait on each other.
import { errorFields, errorMessage, log } from './log.js';

/** Runs jobs one after another per key; a key with nothing waiting is forgotten once its last
 * hold held. */
export class SerialQueues<K> {
  private readonly tails = new Map<K, Promise<void>>();
  private readonly failedHolds = new Set<K>();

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
              if (!held) this.failedHolds.add(key);
            },
            (err) => {
              this.failedHolds.add(key);
              log.error(`a queued turn's hold failed: ${errorMessage(err)}`, errorFields(err));
            },
          )
          .finally(done);
      }
    }
  }
}
