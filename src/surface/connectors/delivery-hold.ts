import type { ServerResponse } from 'node:http';
import { DeliveryHeldError } from '../../base/errors/delivery-held.js';
import type { ConnectorEvents, DeliveryClaim, HeldWrites } from '../../base/ports/store.js';
import { errorFields, log } from '../../base/util/log.js';
import { sendJson } from '../http/http-util.js';

export interface HoldStore {
  readonly connectorEvents: Pick<ConnectorEvents, 'claimDelivery' | 'releaseDelivery'>;
  readonly heldWrites?: HeldWrites | undefined;
}

export class DeliveryHold {
  readonly #store: HoldStore;
  readonly #claim: DeliveryClaim;
  #taken = false;

  constructor(store: HoldStore, claim: DeliveryClaim) {
    this.#store = store;
    this.#claim = claim;
  }

  async carry<T>(
    held: (writes: HeldWrites, claim: DeliveryClaim) => Promise<T>,
    plain: () => Promise<T>,
  ): Promise<T> {
    const writes = this.#store.heldWrites;
    if (writes === undefined) return this.first(plain);
    const result = await held(writes, this.#claim);
    this.#taken = true;
    return result;
  }

  async first<T>(write: () => Promise<T>): Promise<T> {
    await this.#take();
    try {
      return await write();
    } catch (err) {
      await this.#free();
      throw err;
    }
  }

  async answer<T>(res: ServerResponse, status: number, body: T): Promise<void> {
    await this.#take();
    sendJson(res, status, body);
  }

  async #take(): Promise<void> {
    if (this.#taken) return;
    if (!(await this.#store.connectorEvents.claimDelivery(this.#claim))) {
      throw new DeliveryHeldError(this.#claim.connector);
    }
    this.#taken = true;
  }

  async #free(): Promise<void> {
    const { connector, key } = this.#claim;
    try {
      await this.#store.connectorEvents.releaseDelivery(connector, key);
      this.#taken = false;
    } catch (err) {
      log.warn(`${connector} webhook: could not free the hold of a failed write`, errorFields(err));
    }
  }
}

export function withHold<T>(
  hold: DeliveryHold | undefined,
  held: (writes: HeldWrites, claim: DeliveryClaim) => Promise<T>,
  plain: () => Promise<T>,
): Promise<T> {
  return hold === undefined ? plain() : hold.carry(held, plain);
}
