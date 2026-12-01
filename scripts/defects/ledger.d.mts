export type DefectState = 'listed' | 'notabug' | 'written' | 'red' | 'proved' | 'stuck' | 'noprop' | 'gone';

export type DefectRow = {
  id: string;
  behaviour: string;
  sources: string[];
} & (
  | { state: 'listed' }
  | { state: 'written'; test: string }
  | { state: 'red'; test: string; plant: string }
  | { state: 'stuck'; test: string; plant: string }
  | { state: 'proved'; test: string; plant: string }
  | { state: 'noprop'; test: string; reason: string }
  | { state: 'gone'; evidence: string }
  | { state: 'notabug'; reason: string }
);

export interface RawRow {
  id?: string;
  behaviour?: string;
  sources?: string[];
  state?: string;
  test?: string;
  plant?: string;
  reason?: string;
  evidence?: string;
}

export type PlantBuild = 'none' | 'dist' | 'package';

export interface PlantEntry {
  id: string;
  patch: string;
  files: string[];
  owner: string;
  assertion: string;
  failure: string;
  build: PlantBuild;
}

export interface Ledger {
  frozenAt: string;
  rows: DefectRow[];
  intake: DefectRow[];
}

export const LEDGER_FILE: string;
export const PLANTS_FILE: string;
export const PLANT_DIR: string;
export const MOVES: Record<DefectState, DefectState[]>;
export const STATES: DefectState[];
export const FINAL_STATES: DefectState[];
export const BUILDS: PlantBuild[];

export function canMove(from: DefectState, to: DefectState): boolean;
export function isReplayable(row: DefectRow): boolean;
export function pathTo(from: DefectState, to: DefectState): DefectState[] | null;
export function advance(
  row: DefectRow,
  target: DefectState,
  plant: PlantEntry,
): { row: DefectRow; path: DefectState[] } | null;
export function rowProblems(row: RawRow): string[];
export function patchFiles(patchFile: string): string[];
export interface PlantPins {
  id?: string;
  assertion?: string | number | null | undefined;
  failure?: string | number | null | undefined;
}
export function pinProblems(entry: PlantPins): string[];
export function protectedFiles(files: string[]): string[];
export function ownerClass(file: string): 'unit' | 'process' | 'server';
export function entryProblems(entry: PlantEntry, row: RawRow): string[];
export function ledgerProblems(root: string, ledger: Ledger, plants: PlantEntry[]): string[];
export function readLedger(root: string): Ledger;
export function readPlants(root: string): PlantEntry[];
export function formatJson(value: Ledger | PlantEntry[]): string;
export function writeLedger(root: string, ledger: Ledger): void;
