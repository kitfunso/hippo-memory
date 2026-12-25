// The one LLM call behind every DAG summary, kept apart from the graph writes so its request bytes
// are tested on their own.
import { redactSecretsStrict } from '../../base/util/secret-detect.js';
import { describeLlmFailure, type Llm, type LlmFailure } from '../../base/ports/llm.js';
import { certainDefect } from '../../base/memory/memory-quality.js';

export interface DagSummaryOptions {
  llm: Llm;
  model?: string;
  /** Called once per failed attempt. `failure` is set if and only if the model call itself failed;
   * a refused reply carries only the message, and a too short one is not reported. */
  onError?: (msg: string, failure?: LlmFailure) => void;
}

const DAG_SUMMARY_PROMPT =
  `You are summarizing a cluster of facts about a specific topic/entity for a memory system.

Topic: {label}
Facts:
{facts}

` +
  'Write a single concise paragraph (2-4 sentences) that captures all the key information from these facts. ' +
  'This summary will be used to quickly determine if this cluster is relevant to a future query, ' +
  'so include specific names, dates, numbers, and key details. Output ONLY the summary paragraph, no preamble.';

// Output budget for one summary paragraph, and the shortest reply kept as a summary.
const SUMMARY_MAX_TOKENS = 400;
const SUMMARY_MIN_CHARS = 20;

export async function generateDagSummary(
  label: string,
  factContents: string[],
  opts: DagSummaryOptions,
): Promise<string | null> {
  const factsBlock = factContents.map((f, i) => `${i + 1}. ${redactSecretsStrict(f)}`).join('\n');
  // Functions, since `$&` or `$$` in a fact would act as a pattern in a replacement string.
  const prompt = DAG_SUMMARY_PROMPT.replace('{facts}', () => factsBlock).replace('{label}', () =>
    redactSecretsStrict(label),
  );

  const reply = await opts.llm.send({
    model: opts.model,
    maxTokens: SUMMARY_MAX_TOKENS,
    prompt,
  });
  if (!reply.ok) {
    opts.onError?.(describeLlmFailure(reply.failure), reply.failure);
    return null;
  }

  const defect = certainDefect(reply.text);
  if (defect !== null) {
    opts.onError?.(`summary quality refused: ${defect}`);
    return null;
  }
  return reply.text.length >= SUMMARY_MIN_CHARS ? reply.text : null;
}
