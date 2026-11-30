export interface Change {
  status: string;
  path: string;
  from: string;
}

export function parseNameStatus(text: string): Change[];
export function retrievalReasons(
  changes: readonly Change[],
  trace: { readonly files: readonly string[]; readonly folders: readonly string[] },
): string[];
