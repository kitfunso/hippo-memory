import { TestRunner } from 'vitest';

export default class ReplayRunner extends TestRunner {
  async onBeforeTryTask(test, options) {
    await super.onBeforeTryTask(test, options);
    test.meta.replayBody = 'started';
  }

  onAfterTryTask(test, options) {
    test.meta.replayBody = 'returned';
    return super.onAfterTryTask(test, options);
  }

  onTaskFinished(test) {
    if (test.meta.replayBody !== 'started') return;
    test.meta.replayBody = test.result?.hooks?.beforeEach === 'run' ? 'not run' : 'threw';
  }
}
