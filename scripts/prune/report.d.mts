import type { MutationReport } from './kill-matrix.mjs';

export type Mutant = MutationReport['files'][string]['mutants'][number];

export function relativeTo(root: string | undefined, path: string): string;
export function mutantKey(file: string, mutant: Mutant): string;
export function mergeReports(reports: MutationReport[]): MutationReport;
export function staticLines(report: MutationReport, prefixes: string[]): string[];
