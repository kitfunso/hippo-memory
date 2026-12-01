export interface VitestJsonReport {
  testResults?: { name: string; assertionResults?: { ancestorTitles: string[]; title: string; duration?: number }[] }[];
}

export interface CaseTimes {
  times: Record<string, number>;
  duplicates: string[];
}

export interface KillMatrixOptions {
  times?: Record<string, number>;
  duplicates?: string[];
  keep?: RegExp[];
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
export function killMatrix(report: unknown, options?: KillMatrixOptions): KillMatrix;
