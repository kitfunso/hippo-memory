#!/usr/bin/env node
// Hippo CLI entry point: parses argv and dispatches each verb through the table in
// surface/cli/verbs.ts. `hippo help` prints the verb list from that table, so no list is kept here.

import { envReadOnly, envSkipAutoIntegrations, envTenant, validateFlags } from './base/util/env.js';
import { READ_ONLY_REFUSAL } from './base/errors/read-only.js';
import { assertTenantId } from './base/scope/tenant-id.js';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readPackageVersion } from './host/package-version.js';
import { printError } from './surface/cli/output.js';
import { errorFields, errorMessage, isLevelEnabled, log } from './base/util/log.js';
import { hasGroup, isStoreBusy, OPTIONAL_GROUPS, STORE_BUSY_MESSAGE } from './base/ports/store.js';
import type { InfraPorts } from './base/ports/infra.js';
import {
  type CliFlags,
  DASH_TEXT_HINT,
  boolFlag,
  flagValueless,
  flagWasBare,
  isBooleanFlag,
  isStringFlag,
  markValuelessFlag,
  spokenWords,
} from './surface/cli/flag-values.js';
import {
  USAGE_HEADER,
  USAGE_EXAMPLES,
  printAuditPruneUsage,
  printGitHubBackfillUsage,
  printSlackBackfillUsage,
  printSlackWorkspacesUsage,
} from './surface/cli/usage.js';
import {
  type FlagKind,
  type VerbFlags,
  flagKind,
  isKnownFlag,
  undeclaredFlags,
} from './surface/cli/flags.js';
import { assertVerbPorted, CLI_STORE, COMMANDS, type ServedGroups } from './surface/cli/verbs.js';
import type { ConnectorEntryContext } from './surface/cli/connector-source.js';
import type { VerbSpec } from './surface/cli/verb-row.js';
import { CliExit, fail } from './surface/cli/exit.js';
import { runCliCommand } from './surface/cli/cli-runtime.js';

// A command that does not honour --dry-run would ignore it and run for real.
function dryRunRefusal(
  command: string,
  spec: VerbSpec | undefined,
  args: string[],
  flags: CliFlags,
): string | null {
  const only = spec?.dryRun;
  const honoured =
    only === undefined
      ? spec?.flags.switches?.includes('dry-run')
      : only !== false && only.honoured(args, flags);
  if (honoured) return null;
  const where = only ? ` outside \`hippo ${command} ${only.form}\`` : '';
  return `hippo ${command} has no --dry-run${where}, so it would run for real. Nothing was changed.`;
}

function pushRepeatableFlag(flags: CliFlags, key: string, value: string): void {
  if (Array.isArray(flags[key])) {
    // SAFETY: Array.isArray just confirmed flags[key] is an array; the union has no other array
    // member.
    (flags[key] as string[]).push(value);
  } else {
    flags[key] = [value];
  }
}

function setGluedFlag(flags: CliFlags, key: string, value: string, kind: FlagKind): void {
  if (kind === 'switch') {
    flags[key] = value;
  } else if (kind === 'list') {
    if (value !== '') {
      pushRepeatableFlag(flags, key, value);
    } else {
      markValuelessFlag(flags, key, 'empty');
      if (!Array.isArray(flags[key])) flags[key] = true;
    }
  } else {
    if (value === '') markValuelessFlag(flags, key, 'empty');
    flags[key] = value === '' ? true : value;
  }
}

/** A flag name holds no space, so a quoted "--no-verify is banned" is text. */
function isFlagWord(part: string): boolean {
  return part.startsWith('--') && !/^--[^=\s]*\s/.test(part);
}

/** Flags in one quoted word, as "--dry-run --json": a verb that removes must not read them as text. */
function isGluedFlags(part: string): boolean {
  return isKnownFlag(/^--([^=\s]+)\s/.exec(part)?.[1] ?? '');
}

function setSeparatedFlag(
  flags: CliFlags,
  key: string,
  next: string | undefined,
  kind: FlagKind,
): number {
  if (kind === 'switch' && (next === 'true' || next === 'false')) {
    flags[key] = next;
    return 2;
  }
  if (!next || isFlagWord(next) || kind === 'switch') {
    const typedEmpty = next === '' && kind !== 'switch';
    if (kind !== 'switch') markValuelessFlag(flags, key, typedEmpty ? 'empty' : 'bare');
    if (!Array.isArray(flags[key])) flags[key] = true;
    // An empty value still used up its word, or it would count as an extra one.
    return typedEmpty ? 2 : 1;
  }
  if (kind === 'list') pushRepeatableFlag(flags, key, next);
  else flags[key] = next;
  return 2;
}

interface ParsedLine {
  readonly command: string;
  readonly args: string[];
  readonly flags: CliFlags;
}

export function parseArgs(argv: string[]): ParsedLine {
  const [, , command = '', ...rest] = argv;
  const args: string[] = [];
  const flags: CliFlags = {};
  const spec = COMMAND_INDEX.get(command);
  const declared = spec?.flags;

  let i = 0;
  while (i < rest.length) {
    const part = rest[i];
    if (part === '--') {
      args.push(...rest.slice(i + 1));
      break;
    }
    if (isFlagWord(part) || (spec?.destructive && isGluedFlags(part))) {
      const eqIdx = part.indexOf('=');
      const key = part.slice(2, eqIdx > 2 ? eqIdx : undefined);
      if (eqIdx > 2) {
        setGluedFlag(flags, key, part.slice(eqIdx + 1), flagKind(declared, key));
        i++;
      } else {
        i += setSeparatedFlag(flags, key, rest[i + 1], flagKind(declared, key));
      }
    } else if (part === '-h') {
      // Running a verb when help was asked costs more than losing a literal -h; `-- -h` still
      // passes one.
      flags['help'] = true;
      i++;
    } else if (part === '#' && spec?.words && formOf(args, flags, spec.words) !== undefined) {
      // cmd and the zsh of a Mac pass on the comment after a copied line; its options must not count.
      break;
    } else {
      args.push(part);
      i++;
    }
  }

  return { command, args, flags };
}

export function shouldAutoRepairCodexWrapper(currentCommand: string, flags: CliFlags): boolean {
  if (envSkipAutoIntegrations() || envReadOnly()) return false;
  if (!COMMAND_INDEX.get(currentCommand)?.repairsCodexWrapper) return false;
  if (currentCommand === 'init' && boolFlag(flags, 'no-hooks')) return false;
  return true;
}

async function maybeRepairCodexWrapper(currentCommand: string, flags: CliFlags): Promise<void> {
  if (!shouldAutoRepairCodexWrapper(currentCommand, flags)) return;
  try {
    // The installer pulls in the half of the bundle that a prompt hook does without, and with no
    // metadata there is no wrapper to repair.
    const { codexWrapperPathsOn } = await import('./surface/hooks-install/rules/codex-wrapper.js');
    const { processHomes } = await import('./host/agent-homes.js');
    if (!fs.existsSync(codexWrapperPathsOn(processHomes()).metadataPath)) return;
    (await import('./surface/hooks-install/codex-wrapper.js')).repairCodexWrapperIfInstalled();
  } catch (err) {
    log.debug(`codex wrapper not repaired: ${errorMessage(err)}`, errorFields(err));
  }
}

const ROWS: readonly VerbSpec[] = Object.values(COMMANDS);

const COMMAND_INDEX: ReadonlyMap<string, VerbSpec> = new Map(
  Object.entries<VerbSpec>(COMMANDS).flatMap(([verb, spec]) =>
    [verb, ...(spec.aliases ?? [])].map((name): [string, VerbSpec] => [name, spec]),
  ),
);

// Agents run these verbs most; the full listing costs them about 11k tokens per read.
const SHORT_HELP_VERBS: ReadonlySet<string> = new Set([
  'init',
  'remember',
  'supersede',
  'recall',
  'context',
  'outcome',
  'forget',
  'inspect',
  'sleep',
  'status',
  'serve',
  'hook',
  'doctor',
]);

export function usageText(all = false): string {
  if (!all) {
    const lines = Object.entries(COMMANDS)
      .filter(([verb]) => SHORT_HELP_VERBS.has(verb))
      .map(([, spec]) => `\n${spec.usage?.[0]?.split('\n')[1] ?? ''}`);
    const listed = ROWS.filter((row) => row.usage?.length || row.listedLast?.length).length;
    return (
      `${USAGE_HEADER}${lines.join('')}\n\nRun hippo help --all for all ${listed} commands and examples,` +
      ' or hippo <command> --help for one command.'
    );
  }
  const blocks = [
    ...ROWS.flatMap((row) => row.usage ?? []),
    ...ROWS.flatMap((row) => row.listedLast ?? []),
  ];
  return USAGE_HEADER + blocks.join('') + USAGE_EXAMPLES;
}

function printUsage(all = false): void {
  console.log(usageText(all));
}

/** One verb's help blocks as `hippo <verb> --help` prints them, or null for a verb with none. */
export function verbUsage(verb: string): string | null {
  const spec = COMMAND_INDEX.get(verb);
  const usage = [...(spec?.usage ?? []), ...(spec?.listedLast ?? [])];
  return usage.length > 0 ? usage.join('').slice(1) : null;
}

// These sub-commands have fuller usage text than their lines in usageText().
const SUBCOMMAND_USAGE: ReadonlyMap<string, () => void> = new Map([
  ['audit prune', printAuditPruneUsage],
  ['slack backfill', printSlackBackfillUsage],
  ['slack workspaces', printSlackWorkspacesUsage],
  ['github backfill', printGitHubBackfillUsage],
]);

function printHelp(command: string, args: string[]): void {
  const printSubcommandUsage = SUBCOMMAND_USAGE.get(`${command} ${args[0] ?? ''}`);
  if (printSubcommandUsage) printSubcommandUsage();
  else console.log(verbUsage(command) ?? usageText(true));
}

function printVersion(): never {
  console.log(readPackageVersion());
  throw new CliExit(0);
}

/** A value-less --scope parses as boolean true, which consumers coerced to the scope 'true' or dropped; reject it once
 *  here so every command, thin-client relays included, sees only a non-empty string. */
function rejectEmptyScope(flags: CliFlags): void {
  if ('scope' in flags && (!isStringFlag(flags['scope']) || !flags['scope'].trim())) {
    fail('--scope requires a non-empty value (e.g. --scope slack:private:C1).');
  }
}

// parseArgs stores a value-less flag as boolean true, and NaN then survives every downstream guard
// because each comparison against it is false.
function rejectNonNumericFlags(flags: CliFlags, declared: VerbFlags | undefined): void {
  for (const [key, raw] of Object.entries(flags)) {
    if (flagKind(declared, key) !== 'number') continue;
    if (!isStringFlag(raw) || !raw.trim() || !Number.isFinite(Number(raw))) {
      fail(`--${key} requires a numeric value.`);
    }
  }
}

// Reject rather than coerce: consumers read --dry-run both as Boolean() and === true, so no single
// coercion of an inline value would be correct for every one of them.
function rejectValuedSwitches(flags: CliFlags, declared: VerbFlags | undefined): void {
  for (const [key, raw] of Object.entries(flags)) {
    if (flagKind(declared, key) === 'switch' && !isBooleanFlag(raw)) {
      fail(`--${key} takes no value`);
    }
  }
}

const OTHER_STORE_FLAGS: ReadonlySet<string> = new Set(['global', 'tenant', 'tenant-id']);

function checkUnknownFlags(
  command: string,
  args: readonly string[],
  flags: CliFlags,
  spec: VerbSpec | undefined,
): void {
  const declared = spec?.flags;
  // card checks its flags per subcommand, with a stricter message.
  if (command === 'card') return;
  for (const [name, advice] of Object.entries(spec?.removedFlags ?? {})) {
    if (Object.hasOwn(flags, name)) {
      fail(`hippo ${command}: --${name} was removed in 3.0. ${advice}`);
    }
  }
  const flagNames = (keys: readonly string[]): string => keys.map((key) => `--${key}`).join(', ');
  const unknown = Object.keys(flags).filter((key) => !isKnownFlag(key));
  const form = formOf(args, flags, spec?.strictFor);
  const reads = form === undefined ? undefined : [...(spec?.strictFor?.[form] ?? []), 'dry-run'];
  // A warning is too late for a flag that names another store or fewer notes: the wrong ones go.
  const refused = undeclaredFlags(reads ? {} : (declared ?? {}), Object.keys(flags)).filter((key) =>
    reads ? !reads.includes(key) : unknown.includes(key) || OTHER_STORE_FLAGS.has(key),
  );
  if (refused.length > 0 && (reads || spec?.destructive)) {
    const hint = refused.some((key) => key.includes(' '))
      ? ` Write each flag as a word of its own. ${DASH_TEXT_HINT}`
      : '';
    const typed = form ? `${command} ${form}` : command;
    printError(
      `Unknown flag ${flagNames(refused)} for hippo ${typed}. Nothing was changed.${hint}`,
    );
    throw new CliExit(2);
  }
  // main() refuses --dry-run by name on a verb without one, so that flag is not also called
  // ignored.
  const ignored = declared
    ? undeclaredFlags(declared, Object.keys(flags)).filter((key) => key !== 'dry-run')
    : unknown;
  if (ignored.length > 0) {
    printError(
      `hippo: ignoring unknown flag ${flagNames(ignored)}. A later release will reject it.`,
    );
  }
}

function rejectMissingValues(args: readonly string[], flags: CliFlags, spec: VerbSpec): void {
  const { values, lists, mayBeBare } = spec.flags;
  const strict = spec.strictFor
    ? formOf(args, flags, spec.strictFor) !== undefined
    : spec.destructive;
  for (const [key, raw] of Object.entries(flags)) {
    if (!values?.includes(key) && !lists?.includes(key)) continue;
    const bare = key !== mayBeBare && flagWasBare(flags, key);
    const required = strict && key !== 'reason';
    const blank = Array.isArray(raw)
      ? raw.some((item) => !item.trim())
      : isStringFlag(raw) && !raw.trim();
    if (bare || (required && (flagValueless(flags, key) || blank))) {
      fail(`--${key} requires a value. Nothing was changed.`);
    }
  }
}

/** The typed form's key in a table of a verb row: its --flag, else its first word, else ''. */
function formOf(
  args: readonly string[],
  flags: CliFlags,
  table: Readonly<Record<string, number | readonly string[]>> = {},
): string | undefined {
  const first = spokenWords(args)[0] ?? '';
  const byFlag = Object.keys(table).find(
    (key) => key.startsWith('--') && Object.hasOwn(flags, key.slice(2)),
  );
  const form = byFlag ?? (first.startsWith('--') || !Object.hasOwn(table, first) ? '' : first);
  return Object.hasOwn(table, form) ? form : undefined;
}

function rejectExtraWords(
  command: string,
  args: readonly string[],
  flags: CliFlags,
  spec: VerbSpec | undefined,
): void {
  const form = formOf(args, flags, spec?.words);
  if (form === undefined) return;
  const extra = spokenWords(args.slice(spec?.words?.[form]));
  if (extra.length === 0) return;
  const noun = extra.length === 1 ? 'word' : 'words';
  const text = JSON.stringify(extra.join(' '));
  printError(
    `Unexpected ${noun} ${text} for hippo ${command}. Nothing was changed. ` +
      'Put a text of several words in quotes; an option starts with --.',
  );
  throw new CliExit(2);
}

function refuseBadFlags(
  command: string,
  args: string[],
  flags: CliFlags,
  spec: VerbSpec | undefined,
): void {
  if (spec && command !== 'card') rejectMissingValues(args, flags, spec);
  rejectEmptyScope(flags);
  rejectNonNumericFlags(flags, spec?.flags);
  rejectValuedSwitches(flags, spec?.flags);
  checkUnknownFlags(command, args, flags, spec);
  const refusal = Object.hasOwn(flags, 'dry-run')
    ? dryRunRefusal(command, spec, args, flags)
    : null;
  if (refusal) {
    printError(refusal);
    throw new CliExit(2);
  }
  rejectExtraWords(command, args, flags, spec);
}

// Before the verb reads stdin or opens a store, so a hook leaves no row, mirror file or worker.
function stopReadOnly(command: string, mode: 'refuse' | 'skip'): void {
  if (mode === 'skip') {
    log.warn(`hippo ${command}: skipped under HIPPO_READ_ONLY=1`);
    return;
  }
  fail(READ_ONLY_REFUSAL);
}

function wantsVersion(command: string, flags: CliFlags): boolean {
  return command === '--version' || command === '-v' || boolFlag(flags, 'version');
}

function wantsUsage(command: string): boolean {
  return command === '' || command === 'help' || command === '--help' || command === '-h';
}

function answerWithoutStore(command: string, args: string[], flags: CliFlags): boolean {
  if (wantsVersion(command, flags)) printVersion();
  if (command === 'help' && COMMAND_INDEX.has(args[0] ?? '')) {
    printHelp(args[0], args.slice(1));
    return true;
  }
  if (wantsUsage(command)) {
    printUsage(Object.hasOwn(flags, 'all'));
    return true;
  }
  if (Object.hasOwn(flags, 'help')) {
    printHelp(command, args);
    return true;
  }
  return false;
}

async function main(command: string, args: string[], flags: CliFlags): Promise<void> {
  const spec = COMMAND_INDEX.get(command);
  await maybeRepairCodexWrapper(command, flags);
  if (!spec) {
    printError(`Unknown command: ${command}`);
    printUsage();
    throw new CliExit(1);
  }
  assertVerbPorted(spec, CLI_STORE);
  if (spec.readOnly !== undefined && envReadOnly()) {
    stopReadOnly(command, spec.readOnly);
    return;
  }
  const { getHippoRoot } = await import('./host/project-identity.js');
  const hippoRoot = getHippoRoot(process.cwd());
  const run = (): void | Promise<void> =>
    spec.run({ hippoRoot, tenantId: envTenant(), args, flags });
  await (spec.scoped ? (await import('./surface/cli/api-context.js')).cliRequest(run) : run());
}

function servedGroupsOf(store: ConnectorEntryContext['store']): ServedGroups {
  return { kind: store.kind, groups: OPTIONAL_GROUPS.filter((group) => hasGroup(store, group)) };
}

async function runConnectorVerb(
  command: 'slack' | 'github',
  ctx: ConnectorEntryContext & { readonly infra: InfraPorts },
  args: string[],
  flags: CliFlags,
): Promise<void> {
  const spec = COMMANDS[command];
  refuseBadFlags(command, args, flags, spec);
  assertVerbPorted(spec, servedGroupsOf(ctx.store));
  const source = (await import('./surface/cli/connector-source.js')).entryConnectorSource(ctx);
  if (command === 'github') {
    return (await import('./surface/cli/github.js')).runGitHub(source, args, flags);
  }
  return (await import('./surface/cli/slack.js')).runSlack(source, args, flags);
}

export async function runConnectorCommandIn(
  ctx: ConnectorEntryContext & { readonly infra: InfraPorts },
  argv: readonly string[],
): Promise<number> {
  const { command, args, flags } = parseArgs(['', '', ...argv]);
  try {
    if (wantsVersion(command, flags)) printVersion();
    if (wantsUsage(command)) {
      console.log(verbUsage('slack'));
      console.log(verbUsage('github'));
      return 0;
    }
    assertTenantId('runConnectorCommand', ctx.tenantId);
    if (ctx.tenantId.trim() !== ctx.tenantId) {
      throw new Error(
        'runConnectorCommand: tenantId must not be blank or start or end with spaces',
      );
    }
    if (command !== 'slack' && command !== 'github') {
      printError(`runConnectorCommand runs only slack and github, not ${command}`);
      return 1;
    }
    if (Object.hasOwn(flags, 'help')) printHelp(command, args);
    else await runConnectorVerb(command, ctx, args, flags);
    return 0;
  } catch (err) {
    if (err instanceof CliExit) return err.code;
    throw err;
  }
}

/** One warning per on/off variable set to an unknown spelling; the CLI carries on with the safe
 * side. */
function warnUnknownFlagValues(): void {
  for (const entry of validateFlags()) {
    log.warn(`${entry} is not 1, true, on, 0, false or off; the flag takes its safe side`);
  }
}

/** hippo has no short flags, so `-t error` after a quoted text would silently become part of it. */
function warnShortFlag(argv: string[], args: string[]): void {
  const typed = argv.slice(3);
  const end = typed.indexOf('--');
  const words = end < 0 ? typed : typed.slice(0, end);
  const short = words.find((word) => /^-[a-zA-Z]$/.test(word) && args.includes(word));
  if (short === undefined || !args.some((arg) => /\s/.test(arg))) return;
  printError(`hippo: ${short} is not a flag, so it was read as text. Flags have two dashes.`);
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const { command, args, flags } = parseArgs(argv);
  warnUnknownFlagValues();
  warnShortFlag(argv, args);
  try {
    if (answerWithoutStore(command, args, flags)) return;
    refuseBadFlags(command, args, flags, COMMAND_INDEX.get(command));
    if (command === 'context' && boolFlag(flags, 'pinned-only')) {
      await (await import('./surface/cli/prompt-start.js')).startPrompt();
    }
    await runCliCommand(() => main(command, args, flags));
  } catch (err) {
    // The verb printed its own message. The process ends as a success does, never by process.exit,
    // which on Windows aborts Node (libuv async.c) while a fetch still has work in flight.
    if (err instanceof CliExit) {
      process.exitCode = err.code;
      return;
    }
    printError(
      'Error:',
      isStoreBusy(err) ? STORE_BUSY_MESSAGE : err instanceof Error ? err.message : err,
    );
    // The message alone rarely says where it came from; debug is the level that asks for the rest.
    if (isLevelEnabled('debug')) {
      const fields = errorFields(err);
      const stack = fields.stack ? `\n${fields.stack}` : '';
      const cause = fields.cause ? `\n  caused by ${fields.cause}` : '';
      printError(`  thrown as ${fields.errorClass}${stack}${cause}`);
    }
    process.exitCode = 1;
  }
}

// bin/hippo.js calls runCli(); this keeps `node dist/cli.js` working while an import runs nothing.
const entryPath = process.argv[1];
if (
  entryPath &&
  fs.existsSync(entryPath) &&
  fs.realpathSync(entryPath) === fileURLToPath(import.meta.url)
) {
  // runCli reports a verb's failure itself; a throw from before its try (argument parsing, the
  // store root) lands here.
  runCli().catch((err) => {
    log.error('hippo: the command could not start', errorFields(err));
    process.exitCode = 1;
  });
}
