import type { ServerResponse } from 'node:http';
import { DeliveryHeldError } from '../../base/errors/delivery-held.js';
import type { ConnectorEvents, DeliveryClaim } from '../../base/ports/store.js';
import { sendJson } from '../http/http-util.js';

export class DeliveryHold {
  readonly #events: Pick<ConnectorEvents, 'claimDelivery'>;
  readonly #claim: DeliveryClaim;
  #taken = false;

  constructor(events: Pick<ConnectorEvents, 'claimDelivery'>, claim: DeliveryClaim) {
    this.#events = events;
    this.#claim = claim;
  }

  async carry<T>(write: (claim: DeliveryClaim) => Promise<T>): Promise<T> {
    const result = await write(this.#claim);
    this.#taken = true;
    return result;
  }

  async answer<T>(res: ServerResponse, status: number, body: T): Promise<void> {
    if (!this.#taken) {
      if (!(await this.#events.claimDelivery(this.#claim))) {
        throw new DeliveryHeldError(this.#claim.connector);
      }
      this.#taken = true;
    }
    sendJson(res, status, body);
  }
}

export function withHold<T>(
  hold: DeliveryHold | undefined,
  write: (claim: DeliveryClaim | undefined) => Promise<T>,
): Promise<T> {
  return hold === undefined ? write(undefined) : hold.carry(write);
}
