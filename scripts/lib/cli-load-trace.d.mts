export const VERB_LOADED_EXIT: number;

export interface LoadTraceOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly exit?: number;
}

export function distModulesLoaded(args: readonly string[], options: LoadTraceOptions): Promise<string[]>;
