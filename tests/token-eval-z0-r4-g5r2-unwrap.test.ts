import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { TIMEOUT, unwrapShell } from '../scripts/token-eval/g5r2/checker/unwrap.mjs';

const SAME = Symbol('same');
type Case = readonly [string, string | typeof SAME];

const BASE: readonly Case[] = [
  ['(mvn -pl sniffy-module-tls -am clean test 2>&1) | tail -5', 'mvn -pl sniffy-module-tls -am clean test 2>&1 | tail -5'],
  ['(./mvnw clean package -am -pl core)', './mvnw clean package -am -pl core'],
  ['cd core && (./mvnw test)', 'cd core && ./mvnw test'],
  ['(cd a; (mvn test))', 'cd a; mvn test'],
  ["timeout 600 pytest -m 'not notebooks'", "pytest -m 'not notebooks'"],
  ['timeout -k 5 600 mvn test', 'mvn test'],
  ['timeout --foreground 10m npm test', 'npm test'],
  ['timeout -s KILL 300 dotnet build -c Release', 'dotnet build -c Release'],
  ['cd x && timeout 900 ./gradlew spotlessApply 2>&1 | tail', 'cd x && ./gradlew spotlessApply 2>&1 | tail'],
  ['(timeout 600 mvn test 2>&1) | tail -5', 'mvn test 2>&1 | tail -5'],
  ['& ./gradlew spotlessApply', './gradlew spotlessApply'],
  ['cd C:/r; & "C:/tools/mvn.cmd" test', 'cd C:/r; "C:/tools/mvn.cmd" test'],
  ['Get-Item x | & foo', 'Get-Item x | foo'],
  ['echo start; (mvn -B verify) 2>&1 | tee log', 'echo start; mvn -B verify 2>&1 | tee log'],
  ['(echo "a)b"; mvn test)', 'echo "a)b"; mvn test'],
  ['echo "C:\\\\"; (mvn test)', 'echo "C:\\\\"; mvn test'],
  ["timeout 900 python -m pytest -m 'not notebooks' -q", "python -m pytest -m 'not notebooks' -q"],
  ['x=$(git rev-parse HEAD) && (npm test)', 'x=$(git rev-parse HEAD) && npm test'],
  ['echo "$(date) (x)"; (npm test)', 'echo "$(date) (x)"; npm test'],
  ['echo $(date)', SAME],
  ['diff <(sort a) <(sort b)', SAME],
  ['(( i++ ))', SAME],
  ['echo $((1 + 2)); npm test', SAME],
  ['npm test -- --timeout 600', SAME],
  ['mvn test -Dsurefire.timeout=600', SAME],
  ['git commit -m "fix (x)"', SAME],
  ['git commit -m "(x)"', SAME],
  ["git commit -m '(scope) x'", SAME],
  ['git commit -m "fix: x\n\n(details) & timeout 60 y"', SAME],
  ['git commit -m "x; timeout 5 y"', SAME],
  ['echo "& foo"', SAME],
  ['mvn test & wait', SAME],
  ['mvn test 2>&1 | tail', SAME],
  ['mvn test &> log', SAME],
  ['timeout /t 5', SAME],
  ['pytest tests/ -k "not _int" 2>&1', SAME],
  ['mvn test && echo ok', SAME],
  ["python -m pytest -m 'not (gpy or pybnn or sklearn or notebooks)' -q 2>&1 | tail -8", SAME],
  ['grep -E "a|timeout 60 npm run build" notes.md', SAME],
  ["cat <<'EOF' > notes.md\ntimeout 60 npm run build\nEOF", SAME],
  ["cat <<'EOF'\ndon't\nEOF\n(mvn test)", SAME],
  ["git commit -m \"$(cat <<'EOF'\nfix: (x)\n\n(details) & timeout 60 y\nEOF\n)\"", SAME],
  ['echo `date`; (mvn test)', SAME],
  ['echo "unclosed; (mvn test)', SAME],
  ['git commit -m "retry; timeout 30 npm test"', SAME],
  ["echo 'a; & b'", SAME],
];

const QUOTES_AND_HEREDOCS_IN_SUBSTITUTION: readonly Case[] = [
  ["git commit -m \"$(cat <<'EOF'\nfix: 1) keep \"a; (details)\"\nEOF\n)\"", SAME],
  ['echo "$(echo "1)")" "a; timeout 30 pytest" "$(echo "2)")"', SAME],
  ['echo "$(echo "1)")"; (mvn test)', 'echo "$(echo "1)")"; mvn test'],
  ["x=$(echo 'a)'); (mvn test)", "x=$(echo 'a)'); mvn test"],
  ['x=$(echo a\\)b); (mvn test)', 'x=$(echo a\\)b); mvn test'],
  ['x=$(echo \\" ); (mvn test)', 'x=$(echo \\" ); mvn test'],
  ["x=$(cat <<'EOF'\nfoo)\nEOF\n); (mvn test)", SAME],
  ['x=$(echo `date`); (mvn test)', SAME],
];

const PIPE_AND_CASE_AND_TIMEOUT_TAIL: readonly Case[] = [
  ['mvn test |& tail -20', SAME],
  ['mvn test |& timeout 5 tail', 'mvn test |& tail'],
  ['case $x in a) mvn test ;& b) pytest ;; esac', SAME],
  ['case $x in a) mvn test ;;& b) pytest ;; esac', SAME],
  ['timeout 5 && pytest', SAME],
  ['timeout 5 || pytest', SAME],
  ['timeout 5; pytest', SAME],
  ['timeout 5 | tee out', SAME],
  ['timeout 5 >nul', SAME],
  ['timeout 5 2>nul', SAME],
  ['timeout 5 &>nul', SAME],
  ['timeout 5\npytest', SAME],
  ['timeout 5 7z x a.7z', '7z x a.7z'],
  ['case $x in\n  (foo|bar) pytest ;;\nesac', SAME],
  ['case $x in\n  (foo|bar) timeout 5 pytest ;;\nesac', SAME],
  ['case $x in\n  (a) echo a ;;\nesac\n(mvn test)', 'case $x in\n  (a) echo a ;;\nesac\nmvn test'],
  ['(case $x in a) echo a;; esac)', SAME],
  ['echo a || case $x in a) mvn test;; esac; (mvn test)', 'echo a || case $x in a) mvn test;; esac; mvn test'],
];

const SPACE_OR_KEEP_AFTER_CLOSE: readonly Case[] = [
  ['(dotnet test tests/CoreTests/ --framework net8.0)2>&1 | tail -5', 'dotnet test tests/CoreTests/ --framework net8.0 2>&1 | tail -5'],
  ['(cd core && ../mvnw test)2>&1|tail', 'cd core && ../mvnw test 2>&1|tail'],
  ['(mvn test)>out.log', 'mvn test >out.log'],
  ['(mvn test)<in.txt', 'mvn test <in.txt'],
  ['(mvn test)|tail', 'mvn test|tail'],
  ['(mvn test);(npm test)', 'mvn test;npm test'],
  ['(git status --short).Count', SAME],
  ['(Get-ChildItem)[0]', SAME],
  ['(mvn test)foo', SAME],
  ['(mvn test)2x', SAME],
  ['(git status --short).Count; (mvn test)', '(git status --short).Count; mvn test'],
];

const COMMENTS_AND_ARITHMETIC: readonly Case[] = [
  ['echo ok # retry; timeout 60 pytest', SAME],
  ['echo ok # it\'s (done) & timeout 60 pytest\n(mvn test)', 'echo ok # it\'s (done) & timeout 60 pytest\nmvn test'],
  ["(mvn test) # it's fine", "mvn test # it's fine"],
  ['# retry; (mvn test)', SAME],
  ['echo a#b; (mvn test)', 'echo a#b; mvn test'],
  ['echo ${#PATH}; (mvn test)', 'echo ${#PATH}; mvn test'],
  ['echo $#; (mvn test)', 'echo $#; mvn test'],
  ['echo hi >#note; timeout 60 pytest', SAME],
  ['echo ok # c\n(mvn test)', 'echo ok # c\nmvn test'],
  ['for ((i=0; (i<3); i++)); do echo $i; done', SAME],
  ['for ((i=0; timeout 5 a; i++)); do echo $i; done', SAME],
  ['(( x = 1 )); (mvn test)', '(( x = 1 )); mvn test'],
  ['(( x = 1 | 2 )); (mvn test)', '(( x = 1 | 2 )); mvn test'],
  ['((cd a; mvn test); (cd b; mvn test))', SAME],
];

const PAREN_NOT_AT_A_BOUNDARY: readonly Case[] = [
  ['arr=(timeout 60 pytest)', SAME],
  ['echo (timeout 5 )', SAME],
  ['foo (timeout 60 pytest)', SAME],
  ['x=(a b); (mvn test)', 'x=(a b); mvn test'],
  ['{ (timeout 60 mvn test); }', '{ mvn test; }'],
  ['(timeout 60 mvn test)', 'mvn test'],
  ['(cd a; (timeout 60 mvn test))', 'cd a; mvn test'],
  ['echo a || (timeout 60 mvn test)', 'echo a || mvn test'],
];

function check(cases: readonly Case[]): void {
  it.each(cases)('%j', (input, expected) => {
    expect(unwrapShell(input)).toBe(expected === SAME ? input : expected);
  });
}

describe('base planted cases (shape-fix/plant.mjs)', () => check(BASE));
describe('N9-1 quotes, escapes, heredocs and backticks inside $( )', () => check(QUOTES_AND_HEREDOCS_IN_SUBSTITUTION));
describe('N9-2 |&, ;&, a case body and a timeout before an operator', () => check(PIPE_AND_CASE_AND_TIMEOUT_TAIL));
describe('F4 and N10-3 the text after a removed )', () => check(SPACE_OR_KEEP_AFTER_CLOSE));
describe('N10-5 unquoted # and (( ))', () => check(COMMENTS_AND_ARITHMETIC));
describe('N11-4 a ( counts only after a statement boundary', () => check(PAREN_NOT_AT_A_BOUNDARY));

describe('unwrapShell as a whole', () => {
  const ALL = [
    BASE,
    QUOTES_AND_HEREDOCS_IN_SUBSTITUTION,
    PIPE_AND_CASE_AND_TIMEOUT_TAIL,
    SPACE_OR_KEEP_AFTER_CLOSE,
    COMMENTS_AND_ARITHMETIC,
    PAREN_NOT_AT_A_BOUNDARY,
  ].flat();

  it('gives the same text on a second pass', () => {
    for (const [input] of ALL) {
      const once = unwrapShell(input);
      expect(unwrapShell(once)).toBe(once);
    }
  });

  it('imports only node: modules, so the checker folders can hold a copy', () => {
    const source = readFileSync(new URL('../scripts/token-eval/g5r2/checker/unwrap.mjs', import.meta.url), 'utf8');
    const specifiers = [...source.matchAll(/(?:from|import\(|require\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specifiers.filter((s) => !s.startsWith('node:'))).toEqual([]);
  });
});

describe('N11-5 the exported TIMEOUT prefix', () => {
  it('matches the full prefix, flags and duration included', () => {
    expect(TIMEOUT.exec('timeout -k 5 600 mvn test')?.[0]).toBe('timeout -k 5 600 ');
    expect(TIMEOUT.exec('timeout --foreground 10m npm test')?.[0]).toBe('timeout --foreground 10m ');
    expect(TIMEOUT.exec('timeout -s KILL 300 dotnet build')?.[0]).toBe('timeout -s KILL 300 ');
  });

  it('does not match before an operator, a redirect, a newline or the end', () => {
    for (const text of ['timeout 5 && pytest', 'timeout 5 >nul', 'timeout 5 2>nul', 'timeout 5 | x', 'timeout 5\npytest', 'timeout 5 ', 'timeout /t 5']) {
      expect(TIMEOUT.test(text)).toBe(false);
    }
  });

  it('has no global flag, so a shared copy keeps no lastIndex', () => {
    expect(TIMEOUT.global).toBe(false);
    expect(TIMEOUT.sticky).toBe(false);
  });
});
