// The changes a store recorded in one write, and what came back when they were taken back.

/** One column value, as the store holds it. */
export type Cell = null | number | bigint | string | Uint8Array;

export type Row = Readonly<Record<string, Cell>>;

/** A row that was made, a row that went, or a row before and after a change: its key, the columns
 * that moved, and what says whose it is. */
export type Change = { readonly table: string } & (
  | { readonly made: Row; readonly replaces?: string }
  | { readonly gone: Row }
  | { readonly before: Row; readonly after: Row }
);

export interface UndoResult {
  /** Changes taken back, or found already taken back. */
  readonly restored: number;
  /** By table, the changes that could not be taken back. */
  readonly missed: Readonly<Record<string, number>>;
  /** Notes the delete wrote that somebody changed since: each stays, beside the old note. */
  readonly stayed: readonly string[];
  /** Notes left out with their records because someone forgot or rejected one of their texts. */
  readonly barred: readonly string[];
  /** Other rows left as they are for the same reason, by table. */
  readonly barredRecords: Readonly<Record<string, number>>;
  /** Notes that were away and are back, live or faded. */
  readonly notes: number;
  /** Other rows that have the name or the id again. */
  readonly records: number;
  /** Notes that say again who saved them. */
  readonly owners: number;
  /** `table.column` of each recorded column that the store no longer has. */
  readonly lostColumns: readonly string[];
}
