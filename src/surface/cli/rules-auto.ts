// The way around a build of the rule pages, typed or by itself. The worker loads it without rules.ts.
import { buildRulePage, type BuildInput, type RunInput } from '../../domain/rule-page/build.js';
import type { Message } from '../../domain/rule-page/page.js';

/** A project to build, with its new messages; none for a join that did not finish. */
export type Due = readonly [key: string, messages: readonly Message[]];

export interface PagesBuild {
  readonly due: readonly Due[];
  /** The build of one project: its page, its messages and its save. */
  readonly input: (due: Due, index: number) => BuildInput | RunInput;
  readonly stopped: (cause: string) => void;
  /** The last write of a typed build, after every project. */
  readonly end?: () => void;
}

/** One build for each project, so no model call holds the words of two. */
export async function buildPages({ due, input, stopped, end }: PagesBuild): Promise<void> {
  for (const [index, project] of due.entries()) {
    const result = await buildRulePage(input(project, index));
    if (result.kind === 'stopped') return stopped(result.cause);
  }
  end?.();
}
