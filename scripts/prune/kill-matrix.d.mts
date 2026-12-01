export interface VitestJsonReport {
  testResults?: { name: string; assertionResults?: { ancestorTitles: string[]; title: string; duration?: number }[] }[];
}

export interface MutationReport {
  projectRoot?: string;
  files: Record<
    string,
    {
      source?: string;
      mutants: {
        id: string;
        mutatorName: string;
        replacement?: string;
        status: string;
        static?: boolean;
        location: { start: { line: number; column: number }; end: { line: number; column: number } };
        coveredBy?: string[];
        killedBy?: string[];
        atLoad?: boolean;
        duration?: number;
      }[];
    }
  >;
  testFiles?: Record<string, { source?: string; tests: { id: string; name: string }[] }>;
  config?: { ignoreStatic?: boolean; testFiles?: string[] };
}

export interface CaseTimes {
  times: Record<string, number>;
  duplicates: string[];
}

export interface KillMatrixOptions {
  times: Record<string, number>;
  duplicates?: string[];
  keep?: string[];
  area?: string | null;
}

export interface CaseRow {
  key: string;
  kills: number;
  unique: number;
  covers: number;
  ms: number;
  direct: boolean;
  keep: boolean;
  reason: string;
  killIds: string[];
}

export interface KillMatrix {
  status: Record<string, number>;
  killed: number;
  uncovered: number;
  cases: CaseRow[];
}

export function readCaseTimes(report: VitestJsonReport, root: string): CaseTimes;
export function killMatrix(report: MutationReport, options: KillMatrixOptions): KillMatrix;
