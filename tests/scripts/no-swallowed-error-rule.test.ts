import { describe, it } from 'vitest';
import { RuleTester } from 'oxlint/plugins-dev';
import { noSwallowedErrorRule } from '../../tools/oxlint/anti-slop/rules/no-swallowed-error.js';

RuleTester.describe = describe;
RuleTester.it = it;

const emptyCatch = [{ messageId: 'emptyCatch' }];
const emptyHandler = [{ messageId: 'emptyHandler' }];
const ts = (code: string) => ({ code, filename: 'case.ts' });

new RuleTester().run('no-swallowed-error', noSwallowedErrorRule, {
  valid: [
    'try { f(); } catch (err) { log.warn("f failed", err); }',
    'try { f(); } catch (err) { if (!(err instanceof SyntaxError)) throw err; }',
    'try { f(); } catch (err) { expect(err).toBeInstanceOf(TypeError); }',
    'try { f(); } catch (err) { last = err; }',
    'function g() { try { return f(); } catch { return null; } }',
    'for (const x of xs) { try { f(x); } catch { continue; } }',
    'p.catch((err) => { log.warn("p failed", err); });',
    'p.catch((err) => report(err));',
    'p.catch((err) => void console.error(err));',
    'p.catch((err) => { return void console.error(err); });',
    'p.catch(() => fallback);',
    'p.catch(report);',
    'const report = (err) => log(err); p.catch(report);',
    'let noop = () => {}; noop = (err) => log(err); p.catch(noop);',
    'p.then(onValue, (err) => report(err));',
    'p.then(() => undefined);',
    'p.finally(() => {});',
    'void Promise.allSettled([p]);',
    ts('p.catch(((err: Error) => log(err)) satisfies (err: Error) => void);'),
  ],
  invalid: [
    { code: 'try { f(); } catch {}', errors: emptyCatch },
    { code: 'try { f(); } catch (err) {}', errors: emptyCatch },
    { code: 'try { f(); } catch { /* ignore */ }', errors: emptyCatch },
    { code: 'try { f(); } catch {\n  // best effort\n}', errors: emptyCatch },
    { code: 'try { f(); } catch { ; }', errors: emptyCatch },
    { code: 'try { f(); } catch { { } }', errors: emptyCatch },
    { code: 'try { f(); } catch { "ignored"; }', errors: emptyCatch },
    { code: 'try { f(); } catch (err) { err; }', errors: emptyCatch },
    { code: 'try { f(); } catch (err) { const later = () => log(err); }', errors: emptyCatch },
    { code: 'p.catch(() => {});', errors: emptyHandler },
    { code: 'p.catch(() => { /* ignore */ });', errors: emptyHandler },
    { code: 'p.catch(() => undefined);', errors: emptyHandler },
    { code: 'p.catch(() => null);', errors: emptyHandler },
    { code: 'p.catch(() => void 0);', errors: emptyHandler },
    { code: 'p.catch(() => { return; });', errors: emptyHandler },
    { code: 'p.catch(() => { return null; });', errors: emptyHandler },
    { code: 'p.catch(() => { { /* ignored */ } });', errors: emptyHandler },
    { code: 'p.catch(() => { "ignored"; });', errors: emptyHandler },
    { code: 'p.catch(function () {});', errors: emptyHandler },
    { code: 'p?.catch(() => {});', errors: emptyHandler },
    { code: 'async function g() { await f().catch(() => {}); }', errors: emptyHandler },
    { code: 'p.then(onValue, () => {});', errors: emptyHandler },
    { code: 'p.then(onValue, () => undefined);', errors: emptyHandler },
    { code: 'p["catch"](() => {});', errors: emptyHandler },
    { code: 'p["then"](onValue, () => {});', errors: emptyHandler },
    { code: 'const noop = () => {}; p.then(onValue, noop);', errors: emptyHandler },
    { code: 'function noop() {} p.catch(noop);', errors: emptyHandler },
    { ...ts('p.catch((() => {}) satisfies () => void);'), errors: emptyHandler },
    { ...ts('p.catch((() => {}) as () => void);'), errors: emptyHandler },
    { ...ts('const noop = (() => {}) as () => void; p.catch(noop);'), errors: emptyHandler },
  ],
});
