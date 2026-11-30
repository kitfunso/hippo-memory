import {
  isJsonObject,
  isJsonString,
  tryParseJson,
  type JsonObject,
  type JsonValue,
} from '../../base/util/json.js';
import { tryParseUrl } from '../../base/util/net.js';
import { blockHash } from '../../base/util/token-text.js';
import { githubArtifactRef, isGitHubRepoFullName } from '../connectors/github/ref.js';

const GH_PR_CREATE = /^gh\s+pr\s+create(?:\s|$)/;
const SHELL_SEGMENT_BREAK = /&&|\|\||[;|\r\n]/;
const PR_ALREADY_EXISTS = 'already exists:';
const PULL_URL = /https?:\/\/([^\s/@]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)\b/g;

/** A prompt hash and the hash of one UserPromptSubmit block the host showed under it. */
export interface SeenBlock {
  readonly promptHash: string;
  readonly blockHash: string;
}

function* jsonObjects(jsonl: string): Generator<JsonObject> {
  for (const raw of jsonl.split('\n')) {
    if (raw.trim() === '') {
      continue;
    }
    const line = tryParseJson(raw);
    if (isJsonObject(line)) yield line;
  }
}

function* contentBlocks(jsonl: string): Generator<JsonObject> {
  for (const line of jsonObjects(jsonl)) {
    const message = line.message;
    const content = isJsonObject(message) ? message.content : undefined;
    if (!Array.isArray(content)) continue;
    for (const block of content) if (isJsonObject(block)) yield block;
  }
}

function resultText(content: JsonValue | undefined): string {
  if (isJsonString(content)) return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (isJsonObject(b) && isJsonString(b.text) ? b.text : '')).join('\n');
}

function runsPrCreate(command: string): boolean {
  return command.split(SHELL_SEGMENT_BREAK).some((segment) => GH_PR_CREATE.test(segment.trim()));
}

function pullRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const m of text.matchAll(PULL_URL)) {
    const host = tryParseUrl(`https://${m[1]}`)?.hostname;
    const repo = `${m[2]}/${m[3]}`;
    const number = Number(m[4]);
    if (
      host !== undefined &&
      /[.:]/.test(host) &&
      isGitHubRepoFullName(repo) &&
      Number.isSafeInteger(number)
    ) {
      refs.add(
        githubArtifactRef(repo, { kind: 'pull', number }, host === 'github.com' ? undefined : host),
      );
    }
  }
  return [...refs];
}

/** The refs of the pull requests a Claude Code transcript's `gh pr create` calls made, in the order
 * first seen, each once. A call counts when a shell segment of its Bash or PowerShell command
 * starts with `gh pr create` (the command split on `&&`, `||`, `;`, `|` and newlines), its result
 * succeeded and printed exactly one distinct pull URL; a URL that only appears in prose, in the
 * result of another command, beside a second pull URL or after `already exists:` does not count. A
 * GHES host stays in the ref as its host name, lowercased and without a port, the way the GitHub
 * connector names it. */
export function createdPullRefs(jsonl: string): string[] {
  const createCalls = new Set<string>();
  const refs = new Set<string>();
  for (const block of contentBlocks(jsonl)) {
    if (block.type === 'tool_use') {
      const input = block.input;
      if (
        (block.name === 'Bash' || block.name === 'PowerShell') &&
        isJsonString(block.id) &&
        isJsonObject(input) &&
        isJsonString(input.command) &&
        runsPrCreate(input.command)
      ) {
        createCalls.add(block.id);
      }
    } else if (
      block.type === 'tool_result' &&
      isJsonString(block.tool_use_id) &&
      createCalls.has(block.tool_use_id) &&
      block.is_error !== true
    ) {
      const text = resultText(block.content);
      const found = text.includes(PR_ALREADY_EXISTS) ? [] : pullRefs(text);
      if (found.length === 1) refs.add(found[0]);
    }
  }
  return [...refs];
}

function promptText(content: JsonValue | undefined): string | null {
  if (isJsonString(content)) return content;
  if (!Array.isArray(content)) return null;
  const blocks = content.filter(isJsonObject);
  if (blocks.some((b) => b.type === 'tool_result')) return null;
  const texts = blocks.flatMap((b) => (b.type === 'text' && isJsonString(b.text) ? [b.text] : []));
  return texts.length === 0 ? null : texts.join('\n');
}

function hookText(content: JsonValue | undefined): string {
  return Array.isArray(content) ? content.join('\n') : String(content ?? '');
}

/** One pair for each UserPromptSubmit `hook_additional_context` attachment of a Claude Code
 * transcript, in transcript order: the hash of the prompt it fired under and the hash of its text.
 * `blockHash` is the ledger's `emitted_hash`. `promptHash` is the hash of the prompt text the
 * transcript saved; it equals the ledger's `prompt_hash` for a text prompt. An image, attachment
 * or slash-command prompt can differ from the prompt the hook received (the transcript saves the
 * `<command-message>` text for a slash command), and then the `blockHash` values, in order, are the
 * match. Attachments of any other hook event, and any before the first prompt, are left out. */
export function seenBlockHashes(jsonl: string): SeenBlock[] {
  const seen: SeenBlock[] = [];
  let prompt: string | null = null;
  for (const line of jsonObjects(jsonl)) {
    const attached = isJsonObject(line.attachment) ? line.attachment : undefined;
    if (line.type === 'user' && !line.isMeta && !line.isCompactSummary) {
      const message = isJsonObject(line.message) ? line.message : undefined;
      prompt = promptText(message?.content) ?? prompt;
    } else if (line.type === 'attachment' && attached?.type === 'queued_command') {
      prompt = promptText(attached.prompt) ?? prompt;
    } else if (
      line.type === 'attachment' &&
      attached?.type === 'hook_additional_context' &&
      attached.hookEvent === 'UserPromptSubmit' &&
      prompt !== null
    ) {
      seen.push({
        promptHash: blockHash(prompt),
        blockHash: blockHash(hookText(attached.content)),
      });
    }
  }
  return seen;
}
