import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Llm } from '../base/ports/llm.js';
import { claudeCodeLlm, claudePayer } from './claude-code-llm.js';

const SYSTEM = 'Answer only in the form that the message asks for.';

/** The Claude plan that Claude Code is signed in with; undefined for an API key, for a login that can
 * be billed by use, and with no `claude`. */
export async function planLlm(globalRoot: string): Promise<Llm | undefined> {
  // Never a project's folder, whose settings could name another payer.
  const cwd = existsSync(globalRoot) ? globalRoot : homedir();
  return (await claudePayer(cwd)) === 'plan' ? claudeCodeLlm({ system: SYSTEM, cwd }) : undefined;
}
