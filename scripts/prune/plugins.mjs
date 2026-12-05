import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { PlanKind } from '@stryker-mutator/api/core';
import { PluginKind, commonTokens, declareClassPlugin, tokens } from '@stryker-mutator/api/plugin';

const repoPath = (file) => relative(process.cwd(), file).replaceAll('\\', '/');

class PlanDump {
  allTests = [];

  onDryRunCompleted({ result }) {
    this.allTests = result.tests.map((t) => t.id);
  }

  onMutationTestingPlanReady({ mutantPlans }) {
    const out = process.env.PRUNE_PLAN_OUT ?? 'reports/prune/plan.json';
    const mutants = mutantPlans.map((p) => ({
      file: repoPath(p.mutant.fileName),
      line: p.mutant.location.start.line + 1,
      status: p.mutant.status ?? null,
      tests: p.plan === PlanKind.Run ? (p.runOptions.testFilter ?? null) : [],
    }));
    let written = false;
    try {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify({ allTests: this.allTests, mutants }));
      written = true;
    } catch (error) {
      console.error(`prune-plan: could not write ${out} (${error.message}); stopping before any mutant runs`);
    }
    process.once('exit', () => {
      process.exitCode = written ? 0 : 1;
    });
    setTimeout(() => process.emit('SIGINT', 'SIGINT', 2), 0);
  }
}

class Guard {
  static inject = tokens(commonTokens.options);

  constructor(options) {
    if (options.vitest?.related !== false) {
      throw new Error(
        'A prune run needs vitest.related false: with related tests only, a case that reaches the mutant through files the mutated one does not import never runs, so its kill is lost and the case looks redundant.',
      );
    }
    if (options.ignoreStatic === false && options.testFiles?.length) {
      throw new Error(
        'The static pass takes its test files from PRUNE_TEST_FILES (a comma list), not testFiles (--testFiles or -t): with a test filter Stryker turns a static mutant on only after its module has loaded, so the mutant never runs. Drop the filter and set PRUNE_TEST_FILES.',
      );
    }
  }
}

export const strykerPlugins = [
  declareClassPlugin(PluginKind.Reporter, 'prune-plan', PlanDump),
  declareClassPlugin(PluginKind.Reporter, 'prune-guard', Guard),
];
