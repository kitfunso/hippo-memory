import { describe, it } from 'vitest';
import { RuleTester } from 'oxlint/plugins-dev';
import { noSwallowedErrorRule } from '../../tools/oxlint/anti-slop/rules/no-swallowed-error.js';

RuleTester.describe = describe;
RuleTester.it = it;

const emptyCatch = [{ messageId: 'emptyCatch' }];
const emptyHandler = [{ messageId: 'emptyHandler' }];

new RuleTester().run('no-swallowed-error', noSwallowedErrorRule, {
  valid: [
    'try { f(); } catch (err) { log.warn("f failed", err); }',
    'try { f(); } catch (err) { if (!(err instanceof SyntaxError)) throw err; }',
    'try { f(); } catch (err) { expect(err).toBeInstanceOf(TypeError); }',
    'p.catch((err) => { log.warn("p failed", err); });',
    'p.catch((err) => report(err));',
    'p.catch(report);',
    'p.then(onValue, (err) => report(err));',
    'p.then(() => undefined);',
    'p.finally(() => {});',
    'void Promise.allSettled([p]);',
  ],
  invalid: [
    { code: 'try { f(); } catch {}', errors: emptyCatch },
    { code: 'try { f(); } catch (err) {}', errors: emptyCatch },
    { code: 'try { f(); } catch { /* ignore */ }', errors: emptyCatch },
    { code: 'try { f(); } catch {\n  // best effort\n}', errors: emptyCatch },
    { code: 'try { f(); } catch { ; }', errors: emptyCatch },
    { code: 'p.catch(() => {});', errors: emptyHandler },
    { code: 'p.catch(() => { /* ignore */ });', errors: emptyHandler },
    { code: 'p.catch(() => undefined);', errors: emptyHandler },
    { code: 'p.catch(() => null);', errors: emptyHandler },
    { code: 'p.catch(() => void 0);', errors: emptyHandler },
    { code: 'p.catch(() => { return; });', errors: emptyHandler },
    { code: 'p.catch(() => { return null; });', errors: emptyHandler },
    { code: 'p.catch(function () {});', errors: emptyHandler },
    { code: 'async function g() { await f().catch(() => {}); }', errors: emptyHandler },
    { code: 'p.then(onValue, () => {});', errors: emptyHandler },
    { code: 'p.then(onValue, () => undefined);', errors: emptyHandler },
  ],
});
