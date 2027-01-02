// The GitHub CLI port: the caller builds the arguments and reads the output; src/infra/gh-runner.ts
// starts the process.

export interface GhCall {
  /** The folder gh runs in: it picks the repository from there. */
  readonly cwd: string;
  /** More than 0: node reads 0 as no limit. */
  readonly timeoutMs: number;
}

/** gh's stdout, or why there is none. */
export type GhResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly error: string };

export interface GhRunner {
  run(args: readonly string[], call: GhCall): GhResult;
}
