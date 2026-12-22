// `--server <url>`: the team server a command works in place of a local store, and the key it sends.

import { envApiKey } from '../../base/util/env.js';
import { errorMessage } from '../../base/util/log.js';
import { checkHeaderSafe, parseOutboundUrl } from '../../base/util/net.js';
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
  // The paths are appended to the address, so either would swallow them.
  if (/[?#]/.test(raw)) fail('--server takes an address with no query and no fragment');
  const apiKey = envApiKey();
  if (!apiKey) fail('--server needs a key that may review, in HIPPO_API_KEY');
  let url: URL;
  try {
    url = parseOutboundUrl(raw, { setting: '--server' });
    // fetch quotes a header value it rejects, which would print the key.
    checkHeaderSafe('HIPPO_API_KEY', apiKey);
  } catch (err) {
    fail(errorMessage(err));
  }
  return { url: url.href.replace(/\/+$/, ''), apiKey };
}
