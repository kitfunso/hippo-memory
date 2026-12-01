export interface StartPathLoads {
  flags: Record<string, string[]>;
  verbs: Record<string, string[]>;
}

export interface StartPathBaseline {
  flags: Record<string, string[]>;
  core: string[];
  beyondCore: string[];
  verbs: Record<string, number>;
}

export interface FlagMeasure {
  flag: string;
  loaded: string[];
  recorded: number;
  added: string[];
  over: boolean;
}

export interface VerbMeasure {
  verb: string;
  extra: string[];
  ceiling: number;
  over: boolean;
}

export interface FreshModule {
  name: string;
  verbs: string[];
  flags: string[];
}

export interface StartPathMeasure {
  flags: FlagMeasure[];
  verbs: VerbMeasure[];
  fresh: FreshModule[];
  unloadedCore: string[];
}

export interface StartPathReport {
  lines: string[];
  failed: boolean;
}

export function sharedCore(loadsByVerb: Record<string, string[]>): string[];
export function recordBaseline(loads: StartPathLoads): StartPathBaseline;
export function serializeBaseline(baseline: StartPathBaseline): string;
export function parseBaseline(text: string): StartPathBaseline;
export function measureStartPath(loads: StartPathLoads, baseline: StartPathBaseline): StartPathMeasure;
export function reportStartPath(measure: StartPathMeasure): StartPathReport;
