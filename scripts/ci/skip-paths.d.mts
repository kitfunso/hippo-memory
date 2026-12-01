export const SKIP_PATHS: readonly string[];
export function ignoredBy(globs: readonly string[], file: string): boolean;
export function isSkipped(file: string): boolean;
export function firstUnskipped(files: readonly string[]): string | undefined;
