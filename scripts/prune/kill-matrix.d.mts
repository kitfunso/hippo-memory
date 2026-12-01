export interface VitestJsonReport {
  testResults?: {
    name: string;
    assertionResults?: { ancestorTitles: string[]; title: string; duration?: number; status?: string }[];
  }[];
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
        statusReason?: string;
        static?: boolean;
        location: { start: { line: number; column: number }; end: { line: number; column: number } };
        coveredBy?: string[];
        killedBy?: string[];
        atLoad?: boolean;
        duration?: number;
        plant?: { sql: string; variant: string; op: string; clause: string; sites: string[] };
      }[];
    }
  >;
  testFiles?: Record<string, { source?: string; tests: { id: string; name: string }[] }>;
  config?: { ignoreStatic?: boolean; testFiles?: string[]; vitest?: { related?: boolean } };
}

export interface CaseTimes {
  times: Record<string, number>;
  duplicates: string[];
}

export interface KillMatrixOptions {
  times: Record<string, number>;
  duplicates?: string[];
  keep?: string[];
  owners?: string[];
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
  blocking: { key: string; status: string; reason: string }[];
  cases: CaseRow[];
}

export interface OwnerFiles {
  plants?: { owner: string; assertion: string }[];
  catalogue?: { proof?: string }[];
}

export function readCaseTimes(report: VitestJsonReport, root: string): CaseTimes;
export function ownerRules(files: OwnerFiles): string[];
export function killMatrix(report: MutationReport, options: KillMatrixOptions): KillMatrix;
