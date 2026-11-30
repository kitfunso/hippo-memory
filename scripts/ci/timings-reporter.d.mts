export interface ModuleDiagnostic {
  readonly environmentSetupDuration: number;
  readonly prepareDuration: number;
  readonly collectDuration: number;
  readonly setupDuration: number;
  readonly duration: number;
}

export interface TimedModule {
  readonly moduleId: string;
  diagnostic(): ModuleDiagnostic;
}

export function moduleKey(root: string, moduleId: string): string;
export function moduleMs(diagnostic: ModuleDiagnostic): number;
export function timingsOf(root: string, modules: readonly TimedModule[]): Record<string, number>;
export function predictionLine(timings: Record<string, number>, count: number): string;

export default class TimingsReporter {
  onInit(vitest: { config: { root: string } }): void;
  onTestRunEnd(testModules: readonly TimedModule[]): void;
}
