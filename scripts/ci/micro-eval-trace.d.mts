export interface MicroEvalStep {
  kind: 'vitest' | 'python' | 'node' | 'untraced';
  files: string[];
  dir: string;
  configured?: boolean;
  command: string;
}
export interface MicroEvalTrace {
  files: string[];
  untraced: string[];
}

export interface ClosureOptions {
  dist?: boolean;
  into?: (file: string) => boolean;
}

export function stepsOf(workflowText: string, job?: string): MicroEvalStep[];
export function closureOf(root: string, entries: Iterable<string>, options?: ClosureOptions): string[];
export function microEvalTrace(root?: string): MicroEvalTrace;
export interface BuildInputs {
  files: string[];
  untraced: string[];
}
export function buildInputs(root?: string): BuildInputs;
