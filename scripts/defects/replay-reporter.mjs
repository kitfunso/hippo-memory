import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const textOf = (error) => error?.stack || error?.message || String(error);
const textsOf = (errors) => (errors ?? []).map(textOf);
const labelOf = (entity) => (entity.type === 'module' ? 'the file' : `"${entity.name}"`);

export default class ReplayReporter {
  onInit(vitest) {
    if (!vitest.config.outputFile) throw new Error('the replay reporter needs --outputFile=<file>');
    this.out = resolve(vitest.config.root, vitest.config.outputFile);
    this.hooks = new Map();
    this.report = null;
    this.closed = { drained: false, forced: false, errors: [] };
    const logError = vitest.logger.error.bind(vitest.logger);
    vitest.logger.error = (...args) => {
      if (this.report) this.closed.errors.push(args.map(textOf).join(' '));
      logError(...args);
    };
    const record = (error) => this.closed.errors.push(textOf(error));
    process.on('uncaughtExceptionMonitor', record);
    process.on('unhandledRejection', record);
    process.on('beforeExit', () => {
      this.closed.drained = true;
    });
    process.once('exit', () => this.writeClosed());
  }

  onHookStart({ name, entity }) {
    this.hookStates(entity).set(name, 'run');
  }

  onHookEnd({ name, entity }) {
    this.hookStates(entity).set(name, 'pass');
  }

  onProcessTimeout() {
    this.closed.forced = true;
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    const modules = testModules.map((testModule) => this.moduleOf(testModule));
    this.report = { reason, unhandled: textsOf(unhandledErrors), modules };
    writeFileSync(this.out, JSON.stringify(this.report));
  }

  writeClosed() {
    if (this.report) writeFileSync(this.out, JSON.stringify({ ...this.report, closed: this.closed }));
  }

  hookStates(entity) {
    if (!this.hooks.has(entity.id)) this.hooks.set(entity.id, new Map());
    return this.hooks.get(entity.id);
  }

  broken(entity) {
    return [...(this.hooks.get(entity.id) ?? [])].filter(([, state]) => state === 'run').map(([name]) => name);
  }

  testOf(test) {
    const result = test.result();
    const runs = test.diagnostic();
    return {
      title: test.name,
      state: result.state,
      errors: textsOf(result.errors),
      messages: (result.errors ?? []).map((error) => error.message),
      reruns: (runs?.retryCount ?? 0) + (runs?.repeatCount ?? 0),
      brokenHooks: this.broken(test),
    };
  }

  moduleOf(testModule) {
    const suites = [...testModule.children.allSuites()];
    return {
      id: testModule.moduleId,
      state: testModule.state(),
      errors: textsOf(testModule.errors()),
      suiteErrors: suites.flatMap((suite) => textsOf(suite.errors())),
      brokenHooks: [testModule, ...suites]
        .filter((entity) => entity.state() !== 'skipped')
        .flatMap((entity) => this.broken(entity).map((name) => `${name} of ${labelOf(entity)}`)),
      tests: [...testModule.children.allTests()].map((test) => this.testOf(test)),
    };
  }
}
