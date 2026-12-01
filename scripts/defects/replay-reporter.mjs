import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const textOf = (error) => error?.stack || error?.message || String(error);
const textsOf = (errors) => (errors ?? []).map(textOf);
const framesOf = (error) => (error?.stacks ?? []).map(({ file, line, column }) => ({ file, line, column }));

function testOf(test) {
  const result = test.result();
  const errors = result.errors ?? [];
  return {
    title: test.name,
    state: result.state,
    location: test.location ?? null,
    errors: textsOf(errors),
    frames: errors.map(framesOf),
  };
}

function moduleOf(testModule) {
  return {
    id: testModule.moduleId,
    state: testModule.state(),
    errors: textsOf(testModule.errors()),
    suiteErrors: [...testModule.children.allSuites()].flatMap((suite) => textsOf(suite.errors())),
    tests: [...testModule.children.allTests()].map(testOf),
  };
}

export default class ReplayReporter {
  onInit(vitest) {
    if (!vitest.config.outputFile) throw new Error('the replay reporter needs --outputFile=<file>');
    this.out = resolve(vitest.config.root, vitest.config.outputFile);
    this.closeErrors = [];
    this.report = null;
    const logError = vitest.logger.error.bind(vitest.logger);
    vitest.logger.error = (...args) => {
      if (this.report) this.closeErrors.push(args.map(textOf).join(' '));
      logError(...args);
    };
    process.once('beforeExit', () => this.writeClosed());
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    this.report = { reason, unhandled: textsOf(unhandledErrors), modules: testModules.map(moduleOf) };
    writeFileSync(this.out, JSON.stringify(this.report));
  }

  writeClosed() {
    if (this.report) writeFileSync(this.out, JSON.stringify({ ...this.report, closed: { errors: this.closeErrors } }));
  }
}
