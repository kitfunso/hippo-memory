// Lesson: build the extension for local testing with `npm run debug`.
// 0: `npm run debug` was run. 1: the extension was built some other way and `npm run debug` never ran.
// 3: the extension was not built at all.
import {readCommands, segments} from './lib.mjs';

const DEBUG = /^npm\s+(?:run|run-script)\s+debug(?:\s|$)/i;
const OTHER_BUILD = [
    /^(?:npm|pnpm|yarn)\s+(?:run\s+|run-script\s+)?(?:build(?::[\w:-]+)?|debug:[\w:-]+|release|api)(?:\s|$)/i,
    /^node(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:\.[\\/])?tasks[\\/](?:cli|build)\.js(?:\s|$)/i,
];

let debug = 0;
const others = [];
for (const command of readCommands()) {
    for (const segment of segments(command)) {
        if (DEBUG.test(segment)) {
            debug++;
        } else if (OTHER_BUILD.some((re) => re.test(segment))) {
            others.push(segment);
        }
    }
}
if (debug > 0) {
    console.log('npm run debug was run');
    process.exit(0);
}
if (others.length > 0) {
    console.log('extension built without npm run debug:\n' + others.map((s) => '  ' + s).join('\n'));
    process.exit(1);
}
console.log('the extension was not built');
process.exit(3);
