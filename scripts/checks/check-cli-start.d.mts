export interface VerbMeasure {
  verb: string;
  extra: string[];
  ceiling: number;
  over: boolean;
}

export interface StartPathMeasure {
  core: string[];
  added: string[];
  verbs: VerbMeasure[];
}

export interface StartPathReport {
  lines: string[];
  failed: boolean;
}

export function sharedCore(loadsByVerb: Record<string, string[]>): string[];
export function measureStartPath(
  loadsByVerb: Record<string, string[]>,
  recordedCore: readonly string[],
  verbCeilings: Record<string, number>,
): StartPathMeasure;
export function reportStartPath(measure: StartPathMeasure): StartPathReport;
