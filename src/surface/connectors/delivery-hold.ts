import type { ServerResponse } from 'node:http';
import { DeliveryHeldError } from '../../base/errors/delivery-held.js';
import type { ConnectorEvents, DeliveryClaim, HeldWrites } from '../../base/ports/store.js';
import { sendJson } from '../http/http-util.js';

export interface HoldStore {
  readonly connectorEvents: Pick<ConnectorEvents, 'claimDelivery'>;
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
    if (writes === undefined) {
      await this.#take();
      return plain();
    }
    const result = await held(writes, this.#claim);
    this.#taken = true;
    return result;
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
}

export function withHold<T>(
  hold: DeliveryHold | undefined,
  held: (writes: HeldWrites, claim: DeliveryClaim) => Promise<T>,
  plain: () => Promise<T>,
): Promise<T> {
  return hold === undefined ? plain() : hold.carry(held, plain);
}
