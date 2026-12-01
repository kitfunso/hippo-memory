import { writeFileSync } from 'node:fs';
import { PluginKind, declareClassPlugin } from '@stryker-mutator/api/plugin';

class PlanDump {
  onMutationTestingPlanReady({ mutantPlans }) {
    const rows = mutantPlans.map((p) => ({
      file: p.mutant.fileName,
      line: p.mutant.location.start.line + 1,
      status: p.mutant.status ?? null,
      tests: p.runOptions?.testFilter ?? [],
    }));
    writeFileSync(process.env.PRUNE_PLAN_OUT ?? 'reports/prune/plan.json', JSON.stringify(rows));
    setTimeout(() => process.emit('SIGINT', 'SIGINT', 2), 0);
  }
}

export const strykerPlugins = [declareClassPlugin(PluginKind.Reporter, 'prune-plan', PlanDump)];
