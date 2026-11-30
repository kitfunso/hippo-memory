export interface MicroEvalStep {
  kind: 'vitest' | 'python' | 'node' | 'untraced';
  files: string[];
  command: string;
}
export interface MicroEvalTrace {
  files: string[];
  folders: string[];
  untraced: string[];
}

export function stepsOf(ciText: string): MicroEvalStep[];
export function microEvalTrace(root?: string): MicroEvalTrace;
