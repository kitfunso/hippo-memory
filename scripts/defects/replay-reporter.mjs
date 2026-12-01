import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const textOf = (error) => error?.stack || error?.message || String(error);
const textsOf = (errors) => (errors ?? []).map(textOf);
const EACH_HOOKS = ['beforeEach', 'afterEach'];

export default class ReplayReporter {
  onInit(vitest) {
    if (!vitest.config.outputFile) throw new Error('the replay reporter needs --outputFile=<file>');
    this.out = resolve(vitest.config.root, vitest.config.outputFile);
    this.openHooks = new Map();
    this.closeErrors = [];
    this.report = null;
    const logError = vitest.logger.error.bind(vitest.logger);
    vitest.logger.error = (...args) => {
      if (this.report) this.closeErrors.push(args.map(textOf).join(' '));
      logError(...args);
    };
    process.once('exit', () => this.writeClosed());
  }

  onHookStart({ name, entity }) {
    this.countHook(entity, name, 1);
  }

  onHookEnd({ name, entity }) {
    this.countHook(entity, name, -1);
  }

  countHook(entity, name, step) {
    if (entity.type !== 'test') return;
    const key = `${entity.id} ${name}`;
    this.openHooks.set(key, (this.openHooks.get(key) ?? 0) + step);
  }

  testOf(test) {
    const result = test.result();
    const brokenHooks = EACH_HOOKS.filter((name) => (this.openHooks.get(`${test.id} ${name}`) ?? 0) > 0);
    return { title: test.name, state: result.state, errors: textsOf(result.errors), brokenHooks };
  }

  moduleOf(testModule) {
    return {
      id: testModule.moduleId,
      state: testModule.state(),
      errors: textsOf(testModule.errors()),
      suiteErrors: [...testModule.children.allSuites()].flatMap((suite) => textsOf(suite.errors())),
      tests: [...testModule.children.allTests()].map((test) => this.testOf(test)),
    };
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    this.report = { reason, unhandled: textsOf(unhandledErrors), modules: testModules.map((m) => this.moduleOf(m)) };
    writeFileSync(this.out, JSON.stringify(this.report));
  }

  writeClosed() {
    if (this.report) writeFileSync(this.out, JSON.stringify({ ...this.report, closed: { errors: this.closeErrors } }));
  }
}
