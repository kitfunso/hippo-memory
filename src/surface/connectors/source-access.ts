import { errorFields, log } from '../../base/util/log.js';

/** A signed delivery says that the people who can read a source may have changed. */
export interface SourceAccessChange {
  readonly tenantId: string;
  readonly connector: 'slack' | 'github';
  /** The Slack channel id or the GitHub owner/name; null when the delivery names no single one. */
  readonly source: string | null;
}

export type OnSourceAccessChange = (change: SourceAccessChange) => void;

export function tellSourceAccess(tell: OnSourceAccessChange, change: SourceAccessChange): void {
  // A fault of the host must not change the answer to the sender.
  try {
    tell(change);
  } catch (err) {
    log.warn(`${change.connector} webhook: onSourceAccessChange threw`, errorFields(err));
  }
}
