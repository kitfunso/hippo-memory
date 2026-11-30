export interface Change {
  status: string;
  path: string;
  from: string;
}
export interface Trace {
  readonly files: readonly string[];
  readonly folders: readonly string[];
  readonly untraced?: readonly string[];
}

export function parseNameStatus(text: string): Change[];
export function retrievalReasons(changes: readonly Change[], trace: Trace, base?: Trace): string[];
