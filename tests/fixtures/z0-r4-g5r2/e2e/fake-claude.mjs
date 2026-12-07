#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const env = process.env;
if (args[0] === '--version') {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const canary = prompt.includes('Contents of');
fs.appendFileSync(env.FAKE_LOG, `${JSON.stringify({ kind: canary ? 'canary' : 'labeller', cwd: process.cwd().replace(/\\/g, '/'), args })}\n`);
const reply = (result) => console.log(JSON.stringify({ type: 'result', is_error: false, result, session_id: crypto.randomUUID(), modelUsage: { 'claude-opus-5-5': {} } }));
if (canary) {
  reply(env.FAKE_CANARY ?? 'NONE');
  process.exit(0);
}
const file = path.join(process.cwd(), 'labels.tsv');
const rows = fs.readFileSync(file, 'utf8').split('\n').map((line) => (!line || line.startsWith('#') ? line : [line.split('\t')[0], 'pass', ''].join('\t')));
fs.writeFileSync(file, rows.join('\n'));
reply('done');
