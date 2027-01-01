// Who a board write comes from, for its audit row and the owner check.

/** The caller of a board write: the audit actor, and every id its window is known by. */
export interface BoardCaller {
  readonly actor: string;
  /** Empty or absent in a plain terminal, which no owner check stops. */
  readonly windows?: readonly string[];
}
