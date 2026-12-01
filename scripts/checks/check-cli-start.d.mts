export interface VerbMeasure {
  verb: string;
  extra: string[];
  count: number;
  ceiling: number;
  over: boolean;
}

export interface StartPathMeasure {
  core: string[];
  coreOver: boolean;
  verbs: VerbMeasure[];
}

export function measureStartPath(
  loadsByVerb: Record<string, string[]>,
  coreCeiling: number,
  verbCeilings: Record<string, number>,
): StartPathMeasure;
