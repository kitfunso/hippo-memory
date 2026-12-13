export interface StartPathRows {
  flags: Record<string, string[]>;
  verbs: Record<string, string[]>;
}

export interface StartPathLoads extends StartPathRows {
  shipped: StartPathRows;
  hook: { bundle: string[]; dist: string[]; builtins: string[] };
}

export interface RowsBaseline {
  flags: Record<string, string[]>;
  core: string[];
  beyondCore: string[];
  verbs: Record<string, number>;
}

export interface StartPathBaseline extends RowsBaseline {
  shipped: RowsBaseline;
  hook: { bundle: string[]; builtins: string[] };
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

export interface HookMeasure {
  loaded: string[];
  recorded: number;
  added: string[];
  dist: string[];
  builtins: string[];
  recordedBuiltins: number;
  addedBuiltins: string[];
  over: boolean;
}

export interface RowsMeasure {
  flags: FlagMeasure[];
  verbs: VerbMeasure[];
  fresh: FreshModule[];
  unloadedCore: string[];
}

export interface StartPathMeasure extends RowsMeasure {
  shipped: RowsMeasure;
  hook: HookMeasure;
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
