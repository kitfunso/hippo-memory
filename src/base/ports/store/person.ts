import type { Change, UndoResult } from './undo.js';

/** Forgetting a person, and taking that back. */
export interface Person {
  /** Takes `changes` back in one write, last first, never over a value written since. */
  undo(tenantId: string, changes: readonly Change[], actor: string): Promise<UndoResult>;
}
