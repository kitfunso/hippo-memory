// hippo.db's HeldWrites store group: the four connector writes with the delivery's hold taken in
// their own transaction, each on the same body as its plain twin.
import { bound } from '../runtime/bound.js';
import { openStore } from '../runtime/handles.js';
import type { Handles } from '../runtime/open.js';
import type { HeldWrites } from '../../../base/ports/store.js';
import { archiveConnectorEntry, writeConnectorEntry } from './connector-writes.js';
import { parkDeadLetter } from './connector-events.js';
import { markEventSeen } from './events.js';

export function sqliteHeldWrites({ on, files }: Handles): HeldWrites {
  return {
    ...bound<Pick<HeldWrites, 'writeConnectorEntry'>>(
      on,
      {
        writeConnectorEntry: (db, write, claim) => writeConnectorEntry(db, files, write, claim),
      },
      openStore,
    ),
    ...bound<Omit<HeldWrites, 'writeConnectorEntry'>>(on, {
      archiveConnectorEntry: (db, archive, claim) =>
        archiveConnectorEntry(db, files, archive, claim),
      markEventSeen,
      parkDeadLetter,
    }),
  };
}
