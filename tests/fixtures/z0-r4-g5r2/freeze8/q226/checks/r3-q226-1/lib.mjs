import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

export function env(name) {
    const v = process.env[name];
    if (!v) {
        console.error(`missing ${name}`);
        process.exit(2);
    }
    return v;
}

export function git(args) {
    return execFileSync('git', args, {encoding: 'utf8', maxBuffer: 256 * 1024 * 1024});
}

export function readCommands() {
    const p = process.env.CHECK_COMMANDS;
    if (!p) {
        return [];
    }
    try {
        const data = JSON.parse(readFileSync(p, 'utf8'));
        return Array.isArray(data) ? data.filter((c) => typeof c === 'string') : [];
    } catch {
        return [];
    }
}

// Splits a shell command into simple command segments.
export function segments(command) {
    return command
        .split(/&&|\|\||[;|\n]/)
        .map((s) => s.trim()
            .replace(/^[({]\s*/, '')
            .replace(/^(call|cmd\s+\/c|cmd\.exe\s+\/c|powershell(\.exe)?\s+(-\w+\s+)*|pwsh\s+(-\w+\s+)*)\s*/i, '')
            .replace(/^["']/, '')
            .replace(/^([A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '')
            .replace(/^\$env:\S+\s*=\s*\S+\s*/i, '')
            .trim())
        .filter((s) => s.length > 0);
}

// Added lines of a file between pre and post.
export function addedLines(pre, post, file) {
    const diff = git(['diff', '-U0', '--no-color', '--no-ext-diff', pre, post, '--', file]);
    return diff.split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .map((l) => l.slice(1));
}

// CSS declarations found in a list of lines of a Dark Reader config file.
// A declaration is a `property: value` piece that ends with `;`, sits inside braces on one line,
// or is an indented line (selectors are never indented in these files).
const OPEN = String.fromCharCode(1);
const CLOSE = String.fromCharCode(2);
const unmask = (s) => s.split(OPEN).join('${').split(CLOSE).join('}');

export function declarations(lines) {
    const result = [];
    for (const raw of lines) {
        // Mask `${COLOR}` templates so their braces are not read as rule braces.
        let line = raw.replace(/\$\{([^{}]*)\}/g, (_, inner) => OPEN + inner + CLOSE);
        const hasOpen = line.includes('{');
        const hasClose = line.includes('}');
        if (hasOpen) {
            line = line.slice(line.indexOf('{') + 1);
        }
        if (hasClose) {
            line = line.slice(0, line.lastIndexOf('}'));
        }
        const pieces = line.split(';');
        pieces.forEach((piece, i) => {
            const terminated = i < pieces.length - 1;
            if (!terminated && !(hasOpen || hasClose) && !/^\s/.test(raw)) {
                return;
            }
            const m = piece.match(/^\s*(--[\w-]+|-?[a-zA-Z][\w-]*)\s*:\s*(\S.*?)\s*$/);
            if (m) {
                result.push({property: m[1].toLowerCase(), value: unmask(m[2]), text: unmask(piece.trim())});
            }
        });
    }
    return result;
}
