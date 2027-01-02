// The hippo block each agent's instruction file carries, and how init recognises one it wrote
// earlier.
import { createHash } from 'node:crypto';
import { escapeRegex } from '../../../base/util/escape.js';

export const HOOK_MARKERS = {
  start: '<!-- hippo:start -->',
  end: '<!-- hippo:end -->',
};

export interface HookSpec {
  file: string;
  content: string;
  description: string;
}

// Keyed by agent name; callers look an agent up by a string they were given.
export interface HookTable {
  [agent: string]: HookSpec;
}

// Shared by the agents that differ only in the noun, a recall paragraph, the capture lead-in and a
// footer.
const PI_FOOTER =
  'For full integration, copy the hippo-memory Pi extension to `~/.pi/agent/extensions/hippo-memory/`.';
const CODEX_CAPTURE = `When Hippo's Codex wrapper is installed, session-end capture runs automatically.
If the wrapper is not installed, capture a brief summary manually:`;
// Codex runs hippo's prompt hook, which already injects pinned rules and matching memories.
const HOOKED_INTRO = `When Hippo's prompt hook is installed, it injects pinned rules and the
memories that match each prompt, so never load them yourself. If no hippo
memory block has appeared in this session, run this at the start of a task
and read the output before writing any code:
\`\`\`bash
hippo context --auto --budget 1500
\`\`\``;

const contextIntro = (noun: 'task' | 'session'): string => `At the start of every ${noun}, run:
\`\`\`bash
hippo context --auto --budget 1500
\`\`\`
Read the output before writing any code.`;

function agentsBlock(
  noun: 'task' | 'session',
  opts: { intro?: string; recall?: boolean; capture?: string; footer?: string } = {},
): string {
  const recall = opts.recall
    ? `
When stuck or repeating yourself, check if this happened before:
\`\`\`bash
hippo recall "<what's going wrong>" --budget 2000
\`\`\`
`
    : '';
  const capture = opts.capture ?? 'When ending a session, capture a brief summary:';
  const footer = opts.footer ? `\n${opts.footer}\n` : '';
  return `
## Project Memory (Hippo)

${opts.intro ?? contextIntro(noun)}

On errors or unexpected behaviour, record it right then, while you work,
never as a closing step:
\`\`\`bash
hippo remember "<description of what went wrong>" --error
\`\`\`

When you learn something that should outlive this session (a decision and
its reason, a user preference, a lesson), record it right then, while you
work, never as a closing step. Leave out secrets and personal details:
\`\`\`bash
hippo remember "<what you learned and why>"
\`\`\`
${recall}
${capture}
\`\`\`bash
echo '<decisions, errors, lessons: 2-5 bullets>' | hippo capture --stdin
\`\`\`
${footer}`.trim();
}

export const HOOKS: HookTable = {
  'claude-code': {
    file: 'CLAUDE.md',
    description: 'Claude Code',
    content: `
## Project Memory (Hippo)

The installed UserPromptSubmit hook injects pinned rules and the memories
that match each prompt, so never load them yourself. If no hippo memory
block has appeared in this session, run this at the start of a task:
\`\`\`bash
hippo context --auto --budget 1500
\`\`\`

The installed hooks capture the session when it ends, so there is nothing to
record or run by hand.
`.trim(),
  },
  codex: {
    file: 'AGENTS.md',
    description: 'OpenAI Codex',
    content: agentsBlock('task', { intro: HOOKED_INTRO, capture: CODEX_CAPTURE }),
  },
  cursor: { file: 'AGENTS.md', description: 'Cursor', content: agentsBlock('task') },
  openclaw: { file: 'AGENTS.md', description: 'OpenClaw', content: agentsBlock('session') },
  opencode: {
    file: 'AGENTS.md',
    description: 'OpenCode',
    content: agentsBlock('task', { recall: true }),
  },
  pi: {
    file: 'AGENTS.md',
    description: 'Pi',
    content: agentsBlock('session', { footer: PI_FOOTER }),
  },
};

// sha256 of every block text hippo has shipped, current ones included, so init refreshes only
// blocks nobody edited. scripts/checks/check-hook-block-hashes.mjs fails while a text is unlisted.
const SHIPPED_HOOK_HASHES = new Map([
  ['c80e760208aed70f6094757736b9a2f496ba5c30d88bc2a7ae3e128b403dcc6b', 'claude-code'],
  ['75937be6b7fdc2b87bcb08b7fec56757808075db129d99eff3e9f769f80a7781', 'claude-code'],
  ['f1e5815a4b7205c43e2db792215df1943e7853635a1e0f4561b150a41b756451', 'codex'],
  ['c04e48f2896a4fee9ae98f8f832e2d26a3910269df3beb5bcd6baee3cd9db68e', 'claude-code'],
  ['e6b12bd8983c032e5ca8e95a97aeff4178a5a05026d10acad5b2e1b25d5656dd', 'claude-code'],
  ['4c64e11d3e5be68fa547c9248d7553feb645a02f7cf13ba02f7275e1854baf44', 'claude-code'],
  ['293bd319bbc86225a0ee027490a3322a0336257f5832f7fade65e4ffb2530654', 'claude-code'],
  ['15abcece9712279fb4721f7a8f0ba117457400278977beb5cf5b5d7ba49f7b1a', 'codex'],
  ['0c81a6b2c21473313001f624b80ea870e661aecbfda9bfe8503febc0d5f34533', 'codex'],
  ['88e45358aba4f17912f113221c991dc758275991335d1daa4aa1974a69c46769', 'codex'],
  ['e61632fe177450a06541c148a9a4f9182530d8df667806927a99792825903298', 'codex'],
  ['a1415ecda9b2f8f317c233738e4a5ac16e6b2cc385a017c0c8ecfbfacbcab6a3', 'cursor'],
  ['a38c428bbdfc14ec50f6f7b9183785170a4eae1ce9cde60257cca6efc7206b3a', 'cursor'],
  ['0ec9f556abfd55e94f9e6fb47ece0fc5acb841977d144b35a2371e03645d8636', 'cursor'],
  ['40524c3bd5a2eb04036567cc761451961d950995768bccd93a9900b0f75eafea', 'openclaw'],
  ['7b3518e8c0feaa7b8b454cde7743f7598ad14cd9979e1680d0954484e2464aae', 'openclaw'],
  ['1137dcf04568caf011e41db77bc55324faee88bc29c3a5fcc98ab687cd952a16', 'openclaw'],
  ['4601c67c31f41cd5b1324cfccdb1afc66872b7fb0bc1e7c5789ecabb1f6bd942', 'opencode'],
  ['90d9e21d8d1ecbe99a0fc7b7f2d9f8af7b5315a6b4b0203df4f7a9bdc0699b98', 'opencode'],
  ['ca4e00284f1397ed2f2fcc53210c27f63b90edf6b37fd66dad5ee58b94ea3eee', 'opencode'],
  ['8b8f5986d7f7ed15f06e68720d8913c3cab23d94366b411935ca2bbaa334553b', 'pi'],
  ['37767b355e18beac726b05b9e2b898dab8c6135fd7b98f3aa52edc734d5dd283', 'pi'],
  ['6e85a5cccb3cfeaa9a080713754936db730f96376f94cc9a9888a746149c7268', 'pi'],
  ['9943e6f7e3e18cda82197f77f012841916223fd2e026c10196392f9090554dd8', 'claude-code'],
  ['baa311df8f1cf35bc014f27e5e9cf8f9120bfa1594d5a48a4c31d6bf5922b5ae', 'codex'],
  ['0fdf490b8120e538b0f2c2417b844d39da772415715d0572f31c5337162a4912', 'cursor'],
  ['80d457096eabd14cc9a2178c06cb76b2440c02eec4eb117ef9fe57eaa03c3c20', 'openclaw'],
  ['9af7ca33d8b9e96cec2dd519d5a52435ccd7bcb7590a9b1c4f8615da70ac48ce', 'opencode'],
  ['ffb8b55d4ee75b876afabfa75df3836b6aa50cff117120562b71fa28888a5f7b', 'pi'],
  ['349d81d433a8000a92fa99e97eebe88e31f752dec6456198c648bb0953129beb', 'openclaw'],
  ['bfa36159564e9ad10d70a697fe6649ffe5cf7ca7148a10f93ec11ef662dae4ae', 'codex'],
  ['7306f44c8fbe3b984e447a16f8fee722ac8fb975da65c22bffca728c1eef9248', 'cursor'],
  ['13d9be84b4244ae7000b3dc4d69c4050eb62b71934c7ba5c8739bc767e776681', 'openclaw'],
  ['b6bcc2df6a1b4eece14f2a9026cbb316f3b7fc4b79c7f6c33dc718a8ffee71a7', 'opencode'],
  ['49b81d39aa63687a12eeec87c5990845a24f6d5f4ec28d9fcc4b21bf1794663b', 'pi'],
  ['fa04a1801c7b42c03a05725f649c63be1dc965183ba0b085823b9b7211bbd3eb', 'claude-code'],
]);

/**
 * The first hippo block in `text` and the agent whose current or shipped text it is; `owner` is
 * undefined for an edited block.
 */
export function hippoBlock(
  text: string,
): { start: number; end: number; eol: string; inner: string; owner?: string } | null {
  const at = text.indexOf(HOOK_MARKERS.start);
  const start = at + HOOK_MARKERS.start.length;
  const end = text.indexOf(HOOK_MARKERS.end, start);
  if (at < 0 || end < 0) return null;
  // git autocrlf checks these files out with CRLF: match as LF, write back in the file's own
  // ending.
  const raw = text.slice(start, end);
  const inner = raw.replace(/\r\n/g, '\n').trim();
  const owner =
    Object.keys(HOOKS).find((k) => HOOKS[k].content === inner) ??
    SHIPPED_HOOK_HASHES.get(createHash('sha256').update(inner).digest('hex'));
  return { start, end, eol: raw.includes('\r\n') ? '\r\n' : '\n', inner, owner };
}

/** `text` without its hippo blocks and the blank line install puts before each; the rest stays. */
export function withoutHookBlock(text: string): string {
  const re = new RegExp(
    `(?:(?<=\\n)\\r?\\n)?${escapeRegex(HOOK_MARKERS.start)}[\\s\\S]*?${escapeRegex(HOOK_MARKERS.end)}(?:\\r?\\n)?`,
    'g',
  );
  return text.replace(re, '');
}
