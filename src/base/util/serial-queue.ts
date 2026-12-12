// One in-process turn at a time per key, so independent owners never wait on each other.
import { errorFields, errorMessage, log } from './log.js';

/** Runs jobs one after another per key; a key with nothing waiting is forgotten. */
export class SerialQueues<K> {
  private readonly tails = new Map<K, Promise<void>>();

  /** `holdUntil` keeps the key's next job waiting past this one's answer until the promise it
   * returns settles. */
  async run<T>(key: K, job: () => Promise<T>, holdUntil?: () => Promise<void>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, tail);
    await previous;
    const done = (): void => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
      release();
    };
    try {
      return await job();
    } finally {
      if (holdUntil === undefined) done();
      else {
        holdUntil()
          .then(undefined, (err) => {
            log.error(`a queued turn's hold failed: ${errorMessage(err)}`, errorFields(err));
          })
          .finally(done);
      }
    }
  }
}
