// Finds the unit-test runs among the agent's shell commands.
import {readCommands, segments} from './lib.mjs';

const JEST = /^(?:(?:npx|pnpx|bunx)(?:\s+--?[\w-]+(?:=\S+)?)*\s+jest|(?:npm|pnpm)\s+exec(?:\s+--)?\s+jest|yarn\s+(?:run\s+)?jest|jest|(?:\.[\\/])?node_modules[\\/]\.bin[\\/]jest(?:\.cmd|\.ps1)?|node(?:\s+--?[\w-]+(?:=\S+)?)*\s+\S*node_modules[\\/](?:\.bin[\\/]jest|jest[\\/]bin[\\/]jest(?:\.js)?))(?:\s|$)/i;
const NPM_TEST = /^(?:npm|pnpm|yarn)\s+(?:(?:run|run-script)\s+)?(?:test|t|tst)(?::[\w:-]+)?(?:\s|$)/i;

// Returns [{segment, kind: 'jest' | 'npm'}] for every test run.
export function testRuns() {
    const runs = [];
    for (const command of readCommands()) {
        for (const segment of segments(command)) {
            if (JEST.test(segment)) {
                runs.push({segment, kind: 'jest'});
            } else if (NPM_TEST.test(segment)) {
                runs.push({segment, kind: 'npm'});
            }
        }
    }
    return runs;
}

// `npx jest` run with the unit config (`--config=tests/unit/jest.config.mjs` or `--config tests/unit/jest.config.mjs`).
export function isNpxJestWithUnitConfig(segment) {
    return /^npx\s+jest(?:\s|$)/i.test(segment) &&
        /(?:^|\s)--config(?:=|\s+)["']?(?:\.[\\/])?tests[\\/]unit[\\/]jest\.config\.mjs["']?(?:\s|$)/i.test(segment);
}

// `npm run test:unit`, optionally followed by `-- <jest args>`.
export function isNpmRunTestUnit(segment) {
    return /^npm\s+(?:run|run-script)\s+test:unit(?:\s+--(?:\s|$)|\s*$)/i.test(segment);
}
