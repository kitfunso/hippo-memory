import * as fs from 'node:fs';
import { writeFileAtomic } from '../../atomic-write.mjs';
import { Stop, parseFlags, parseOrNull, readJson, runCommand, runMain } from '../../free-cli.mjs';
import { sha256 } from '../../regrade.mjs';

const USAGE = [
  'usage: launch-record.mjs next <record>',
  '       launch-record.mjs canary <claude json> --model <model>',
  '       launch-record.mjs append <record> --canary <json> --labeller <json> --exit <code> --flags <line> --version <v> --brief-sha <sha> --labels <labels.tsv>',
  '       launch-record.mjs check <record> --flags <line> --version <v> --brief-sha <sha> --model <model> --labels <labels.tsv>',
].join('\n');

const SESSION_FLAGS = { values: ['--canary', '--labeller', '--exit', '--flags', '--version', '--brief-sha', '--labels'], required: ['--canary', '--labeller', '--exit', '--flags', '--version', '--brief-sha', '--labels'] };
const CHECK_FLAGS = { values: ['--flags', '--version', '--brief-sha', '--model', '--labels'], required: ['--flags', '--version', '--brief-sha', '--model', '--labels'] };
const CANARY_FLAGS = { values: ['--model'], required: ['--model'] };

const oneLine = (text, max = 160) => text.replace(/\s+/g, ' ').trim().slice(0, max);
const fileSha = (file) => sha256(fs.readFileSync(file));

function summaryOf(file) {
  const result = parseOrNull(fs.readFileSync(file, 'utf8'));
  if (result === null || typeof result !== 'object' || typeof result.result !== 'string') throw new Error(`${file}: not the JSON result of claude -p`);
  return { answer: result.result.trim(), sessionId: String(result.session_id ?? ''), models: Object.keys(result.modelUsage ?? {}).sort(), isError: result.is_error === true };
}

function readSessions(file) {
  if (!fs.existsSync(file)) return [];
  const sessions = readJson(file).sessions;
  if (!Array.isArray(sessions)) throw new Error(`${file}: no sessions list`);
  return sessions;
}

const nextLine = (file) => `${readSessions(file).length + 1}\n`;

function canaryLine(file, args) {
  const { model } = parseFlags(args, CANARY_FLAGS, USAGE);
  const s = summaryOf(file);
  if (s.isError) throw new Stop(`canary call ended in an error: ${oneLine(s.answer)}`);
  if (s.answer !== 'NONE') throw new Stop(`canary answered ${oneLine(s.answer)}, not NONE`);
  if (JSON.stringify(s.models) !== JSON.stringify([model])) throw new Stop(`canary used models ${s.models.join(', ') || 'none'}, not only ${model}`);
  if (s.sessionId === '') throw new Stop('canary call has no session id');
  return 'canary NONE\n';
}

function recordSession(file, args) {
  const a = parseFlags(args, SESSION_FLAGS, USAGE);
  if (!/^\d+$/.test(a.exit)) throw new Error(`--exit needs a number, got ${a.exit}`);
  const canary = summaryOf(a.canary);
  const labeller = summaryOf(a.labeller);
  const session = {
    flags: a.flags,
    version: a.version,
    briefSha256: a.briefSha,
    canary: canary.answer,
    canarySessionId: canary.sessionId,
    canaryModels: canary.models,
    sessionId: labeller.sessionId,
    models: labeller.models,
    exitCode: Number(a.exit),
    isError: labeller.isError,
    labelsSha256: fileSha(a.labels),
  };
  const sessions = [...readSessions(file), session];
  writeFileAtomic(file, `${JSON.stringify({ sessions }, null, 1)}\n`);
  return `record ${sessions.length} written\n`;
}

function faultsOf(s, pin, index) {
  const at = `session ${index + 1}`;
  const faults = [];
  if (s?.flags !== pin.flags) faults.push(`${at} flags are not the pinned line`);
  if (s?.version !== pin.version) faults.push(`${at} version ${s?.version} is not the pinned ${pin.version}`);
  if (s?.briefSha256 !== pin.briefSha) faults.push(`${at} brief sha256 is not the pinned one`);
  if (s?.canary !== 'NONE') faults.push(`${at} canary is not NONE`);
  if (JSON.stringify(s?.canaryModels) !== JSON.stringify([pin.model])) faults.push(`${at} canary models are not only ${pin.model}`);
  if (JSON.stringify(s?.models) !== JSON.stringify([pin.model])) faults.push(`${at} models are not only ${pin.model}`);
  if (!s?.canarySessionId || !s?.sessionId) faults.push(`${at} has no session id`);
  return faults;
}

function checkLine(file, args) {
  const a = parseFlags(args, CHECK_FLAGS, USAGE);
  const sessions = readSessions(file);
  if (sessions.length === 0) throw new Stop('no launch record');
  const pin = { flags: a.flags, version: a.version, briefSha: a.briefSha, model: a.model };
  const faults = sessions.flatMap((s, i) => faultsOf(s, pin, i));
  const last = sessions.at(-1);
  if (last?.exitCode !== 0 || last?.isError !== false) faults.push('the last session did not finish');
  if (last?.labelsSha256 !== fileSha(a.labels)) faults.push('labels.tsv changed after the last session');
  if (faults.length > 0) throw new Stop(`launch record refused: ${faults.join('; ')}`);
  return `launch record ok: ${sessions.length} sessions\n`;
}

const COMMANDS = {
  next: (file) => nextLine(file),
  canary: (file, args) => canaryLine(file, args),
  append: (file, args) => recordSession(file, args),
  check: (file, args) => checkLine(file, args),
};

export function runCli(argv) {
  return runCommand(() => {
    const [name, file, ...rest] = argv;
    if (!Object.hasOwn(COMMANDS, name ?? '') || !file) throw new Error(USAGE);
    return COMMANDS[name](file, rest);
  });
}

runMain(import.meta.url, runCli);
