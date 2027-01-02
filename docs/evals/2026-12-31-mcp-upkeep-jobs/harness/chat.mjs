// One chat: a `hippo mcp` child of one run, held open, with a picture of the store before the first call and after
// each one. usage: node chat.mjs <meta file>
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const metaFile = process.argv[2];
const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
const write = (kind, row) =>
  appendFileSync(metaFile.replace(/json$/, `${kind}.jsonl`), `${JSON.stringify(row)}\n`);
const db = new DatabaseSync(meta.db, { readOnly: true });
const TABLES = ['memories', 'dormant_memories', 'consolidation_runs'];
function picture(after) {
  const rows = TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]);
  write('pictures', { at: new Date().toISOString(), after, ...Object.fromEntries(rows) });
}
const child = spawn('node', [join(meta.repo, 'bin/hippo.js'), 'mcp'], {
  cwd: meta.project,
  env: meta.env,
  stdio: ['pipe', 'pipe', 'ignore'],
});
const waiting = new Map();
createInterface({ input: child.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  waiting.get(message.id)?.(message);
});
let id = 0;
const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const ask = (method, params) =>
  new Promise((done) => {
    const mine = ++id;
    waiting.set(mine, done);
    send({ id: mine, method, params });
  });
const hello = await ask('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'agent', version: '1' },
});
send({ method: 'notifications/initialized' });
picture('start');

async function answer(socket, { method, params }) {
  if (method === 'end') {
    picture('end');
    child.stdin.end();
    server.close();
    socket.end('ended\n');
    return;
  }
  const reply = await ask(method, params);
  if (method === 'tools/call') {
    write('calls', { at: new Date().toISOString(), ...params, reply: reply.result ?? reply.error });
    picture(params.name);
  }
  if (method === 'tools/list') reply.instructions = hello.result?.instructions;
  socket.end(`${JSON.stringify(reply)}\n`);
}
const server = createServer((socket) => {
  createInterface({ input: socket }).once('line', (line) => answer(socket, JSON.parse(line)));
});
server.listen(join(meta.dir, 'chat.sock'));
