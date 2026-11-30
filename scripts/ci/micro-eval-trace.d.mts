export interface MicroEvalStep {
  kind: 'vitest' | 'python';
  files: string[];
}
export interface MicroEvalTrace {
  files: string[];
  folders: string[];
}

export function stepsOf(ciText: string): MicroEvalStep[];
export function microEvalTrace(root?: string): MicroEvalTrace;
