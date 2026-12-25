// Why a store refused to open, kept in base so the db layer throws it and doctor tells it apart
// past the port.

/** Thrown when a database's schema needs a newer binary; doctor picks the upgrade fix over a
 * permissions fix for it. */
export class IncompatibleBinaryError extends Error {}

/** Thrown when the disk that holds a store has no room for the files SQLite makes on each open. */
export class StoreDiskFullError extends Error {
  constructor(hippoRoot: string, options?: ErrorOptions) {
    super(`no space left on the disk that holds ${hippoRoot}; free some space and retry`, options);
  }
}

/** What doctor tells the user to do about a store that did not open. */
export function openFix<E>(err: E): string {
  if (err instanceof IncompatibleBinaryError) return 'npm install -g hippo-memory@latest';
  if (err instanceof StoreDiskFullError) return 'free some disk space';
  return 'check file permissions on the .hippo folder';
}
