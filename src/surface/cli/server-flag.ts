// `--server <url>`: the team server a command works in place of a local store, and the key it sends.

import { envApiKey } from '../../base/util/env.js';
import { errorMessage } from '../../base/util/log.js';
import { parseOutboundUrl } from '../../base/util/net.js';
import { type CliFlags, boolFlag, stringFlagOrExit } from './flag-values.js';
import { fail } from './exit.js';

export interface ServerTarget {
  readonly url: string;
  readonly apiKey: string;
}

/** Undefined without `--server`. Only HIPPO_API_KEY is sent, never the local server's own key. */
export function serverFlag(flags: CliFlags): ServerTarget | undefined {
  const raw = stringFlagOrExit(flags, 'server');
  if (raw === undefined) return undefined;
  if (boolFlag(flags, 'global')) fail('--server and --global name two different stores: use one');
  let url: URL;
  try {
    url = parseOutboundUrl(raw, { setting: '--server' });
  } catch (err) {
    fail(errorMessage(err));
  }
  const apiKey = envApiKey();
  if (!apiKey) fail('--server needs a key that may review, in HIPPO_API_KEY');
  return { url: url.href.replace(/\/+$/, ''), apiKey };
}
