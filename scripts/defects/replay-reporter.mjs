import { appendFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const textOf = (error) => error?.stack || error?.message || String(error);
const textsOf = (errors) => (errors ?? []).map(textOf);
const labelOf = (entity) => (entity.type === 'module' ? 'the file' : `"${entity.name}"`);

export default class ReplayReporter {
  onInit(vitest) {
    if (!vitest.config.outputFile) throw new Error('the replay reporter needs --outputFile=<file>');
    this.out = resolve(vitest.config.root, vitest.config.outputFile);
    this.events = `${this.out}.events`;
    writeFileSync(this.events, '');
    this.note({ type: 'armed' });
    const logError = vitest.logger.error.bind(vitest.logger);
    vitest.logger.error = (...args) => {
      this.fault('vitest logged an error', args.map(textOf).join(' '));
      logError(...args);
    };
    process.on('uncaughtExceptionMonitor', (error) => this.fault('an uncaught exception', textOf(error)));
    process.on('unhandledRejection', (error) => this.fault('an unhandled rejection', textOf(error)));
    process.on('beforeExit', () => this.note({ type: 'drained' }));
    process.on('exit', (code) => this.note({ type: 'exit', code }));
  }

  note(entry) {
    appendFileSync(this.events, `${JSON.stringify(entry)}\n`);
  }

  fault(what, text) {
    this.note({ type: 'fault', what, text });
  }

  onHookStart({ name, entity }) {
    this.note({ type: 'hook', edge: 'start', name, entity: entity.id, label: labelOf(entity) });
  }

  onHookEnd({ name, entity }) {
    this.note({ type: 'hook', edge: 'end', name, entity: entity.id, label: labelOf(entity) });
  }

  onProcessTimeout() {
    this.fault('vitest did not shut down by itself', 'its close timed out and it forced the exit');
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    const modules = testModules.map((testModule) => this.moduleOf(testModule));
    writeFileSync(this.out, JSON.stringify({ reason, unhandled: textsOf(unhandledErrors), modules }));
  }

  testOf(test) {
    const result = test.result();
    const runs = test.diagnostic();
    return {
      id: test.id,
      title: test.name,
      state: result.state,
      errors: textsOf(result.errors),
      messages: (result.errors ?? []).map((error) => error?.message),
      reruns: (runs?.retryCount ?? 0) + (runs?.repeatCount ?? 0),
      neverRan: result.state === 'skipped' && test.task !== undefined && test.task.result?.pending !== true,
    };
  }

  moduleOf(testModule) {
    const suites = [...testModule.children.allSuites()];
    return {
      id: testModule.moduleId,
      state: testModule.state(),
      errors: textsOf(testModule.errors()),
      suiteErrors: suites.flatMap((suite) => textsOf(suite.errors())),
      tests: [...testModule.children.allTests()].map((test) => this.testOf(test)),
    };
  }
}
