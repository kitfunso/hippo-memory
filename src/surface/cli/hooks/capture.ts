// `hippo capture`: extracts memories from piped text, a file or a session transcript.
import { envCaptureScripted } from '../../../base/util/env.js';
import { runCapture, type CaptureOptions } from '../../capture/command.js';
import { readHookStdin } from '../stdin.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  stringFlag,
  stringFlagOrExit,
} from '../flag-values.js';
import { captureTarget, hostSessionId } from '../hook-runtime.js';
import { fail } from '../exit.js';
import { cliGlobalRoot } from '../cli-global.js';
import { isSharedStore } from '../../../host/config-file.js';
import { isPrivateChat } from '../../../host/private-chat.js';

const HOME_LINE =
  'Others read this store, so these notes go to your home store. To give the team one: hippo remember <text>';

export async function handleCapture({ hippoRoot, tenantId, flags }: CommandContext): Promise<void> {
  const { captureSource, captureFile, transcriptPath } = captureSourceFlags(flags);

  // Bounded, and only when last-session has no explicit path: the --stdin source keeps its own
  // blocking read in src/surface/capture/ by design.
  const bounded =
    captureSource === 'last-session' && !transcriptPath
      ? await readHookStdin()
      : { text: undefined, timedOut: false };

  const useGlobal = boolFlag(flags, 'global');
  const asked = useGlobal ? cliGlobalRoot() : hippoRoot;
  // Only a chat file says who spoke, so any other text could be the agent's.
  const othersRead = captureSource !== 'last-session' && isSharedStore(asked);
  const home =
    othersRead || isPrivateChat(hostSessionId())
      ? (await import('../private-store.js')).privateNotesPlace(hippoRoot)
      : undefined;
  if (othersRead) console.log(HOME_LINE);
  const root = home?.root ?? asked;
  await runCapture(captureTarget(root, 'full'), {
    source: captureSource,
    filePath: captureFile,
    transcriptPath,
    stdinText: bounded.text,
    stdinTimedOut: bounded.timedOut,
    logFile: stringFlag(flags, 'log-file'),
    dryRun: boolFlag(flags, 'dry-run'),
    global: useGlobal,
    tenantId,
    scriptedIsHuman: envCaptureScripted(),
    ...(home && { originProject: home.project, saveMessages: false }),
  });
}

interface CaptureSourceFlags {
  readonly captureSource: CaptureOptions['source'];
  readonly captureFile: string | undefined;
  readonly transcriptPath: string | undefined;
}

function captureSourceFlags(flags: CliFlags): CaptureSourceFlags {
  let captureSource: CaptureOptions['source'] | null = null;
  let captureFile: string | undefined;
  let transcriptPath: string | undefined;

  if (boolFlag(flags, 'stdin')) {
    captureSource = 'stdin';
  } else if (boolFlag(flags, 'file')) {
    captureSource = 'file';
    captureFile = stringFlagOrExit(flags, 'file');
  } else if (boolFlag(flags, 'last-session')) {
    captureSource = 'last-session';
  }

  if (boolFlag(flags, 'transcript')) {
    transcriptPath = stringFlagOrExit(flags, 'transcript');
    if (!captureSource) captureSource = 'last-session';
  }

  if (!captureSource) {
    fail(
      'Usage: hippo capture --stdin|--file <path>|--last-session [--transcript <path>] [--log-file <path>] ' +
        '[--dry-run] [--global]',
    );
  }
  return { captureSource, captureFile, transcriptPath };
}
