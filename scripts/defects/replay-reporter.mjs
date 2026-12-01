import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const textsOf = (errors) => (errors ?? []).map((error) => error.stack || error.message || String(error));

function moduleOf(testModule) {
  return {
    id: testModule.moduleId,
    state: testModule.state(),
    errors: textsOf(testModule.errors()),
    suiteErrors: [...testModule.children.allSuites()].flatMap((suite) => textsOf(suite.errors())),
    tests: [...testModule.children.allTests()].map((test) => {
      const result = test.result();
      return { title: test.name, state: result.state, errors: textsOf(result.errors) };
    }),
  };
}

export default class ReplayReporter {
  onInit(vitest) {
    this.root = vitest.config.root;
    this.out = vitest.config.outputFile;
    if (!this.out) throw new Error('the replay reporter needs --outputFile=<file>');
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    const report = { reason, unhandled: textsOf(unhandledErrors), modules: testModules.map(moduleOf) };
    writeFileSync(resolve(this.root, this.out), JSON.stringify(report));
  }
}
