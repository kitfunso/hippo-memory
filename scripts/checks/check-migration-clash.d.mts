export interface OpenPr {
  number: number;
  files: readonly { path: string }[];
}

export interface MigrationClash {
  file: string;
  owner: string;
}

export function ghSkipReason(err: { code?: string; status?: number; stderr?: string; message?: string }): string | null;
export function findClashes(input: {
  mine: readonly string[];
  onMaster: readonly string[];
  prs: readonly OpenPr[];
  own: number | null;
}): { clashes: MigrationClash[]; nextFree: number };
