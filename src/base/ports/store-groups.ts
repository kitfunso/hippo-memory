// The optional groups only feature verbs reach: connectors, the records kept beside memories, and
// review. A store without them still serves recall, remember and context; each surface leaves out
// what needs them when it binds.
import type { ConnectorEvents, ConnectorWrites, HeldWrites } from './store/connectors.js';
import type { Quarantine } from './store/quarantine.js';
import type { Objects } from './store/objects.js';
import type { Asks } from './store/asks.js';
import type { Cards } from './store/cards.js';
import type { Conflicts } from './store/conflicts.js';
import type { Rejections } from './store/rejections.js';

/** The connector webhooks and verbs, and the queue a held row waits in; without
 * them, both webhooks and /v1/quarantine answer 501. */
export interface ConnectorGroups {
  /** A write that carries a connector event or a review record. */
  readonly connectorWrites: ConnectorWrites;
  /** Both connector webhooks' dedup, dead letters and tenant routing. */
  readonly connectorEvents: ConnectorEvents;
  /** A store sets it when each write takes the passed claim in the write's own transaction; without
   * it a delivery takes its hold with claimDelivery before it writes. */
  readonly heldWrites: HeldWrites;
  readonly quarantine: Quarantine;
}

/** Records kept beside memories; without them, the object routes answer 501 and `hippo card`
 * refuses. */
export interface RecordGroups {
  /** Decisions, incidents, policies, skills, predictions and the other object kinds. */
  readonly objects: Objects;
  readonly cards: Cards;
  /** The questions agents put to Keith on the board. */
  readonly asks: Asks;
}

/** What memories disagree on and the values an operator refused; without them, hippo_conflicts
 * and hippo_resolve answer not ported. */
export interface ReviewGroups {
  /** Conflict listing and resolving. */
  readonly conflicts: Conflicts;
  readonly rejections: Rejections;
}
