// `hippo capture --last-session` for a caller whose transcript was read on another machine: its
// project names the rows, never the store's folder.
import { BadRequestError } from '../../base/errors/api-errors.js';
import type { ContextWith, EntryContext } from '../../api/types.js';
import { assertCallerIds, type CallerProject } from '../../api/prompt-hook.js';
import { assertCallerProject, projectNames } from '../../base/scope/project-identity.js';
import { scrubForSharing } from './share-scrub.js';
import { captureExtractedItems, heldKeysOf, type CaptureTally } from './command.js';
import { detachedEmbedder } from '../../api/embeddings.js';
import { neighbourFinder } from './neighbours.js';
import {
  boldTwins,
  extractFromTexts,
  scrubbedItems,
  type BoldTwin,
  type ExtractedItem,
} from './extract.js';
import { withEntryInfra } from '../entry-infra.js';
import { withDetached } from '../../api/detached.js';
import { itemScopes } from '../../api/personal-items.js';
import { log } from '../../base/util/log.js';

/** A context whose store has the captures group, which a session's capture reads and writes. */
export type CaptureContext = EntryContext<ContextWith<'captures'>>;

const MAX_TEXTS = 30;
const MAX_TEXT_BYTES = 32 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const MAX_ITEMS = 50;

export interface SessionCaptureRequest {
  readonly sessionId: string;
  readonly project: CallerProject;
  /** The session's turns, as sessionTail returns them; scrubbed again here, since the caller's
   * scrub is not trusted. */
  readonly texts: readonly string[];
  /** When the chat began (ISO). Unset, a text with the words of a deleted note is never saved. */
  readonly chatStartedAt?: string;
}

export type SessionCaptureResult = Readonly<CaptureTally> & {
  /** How many of `captured` went to the caller's own memories, when any did. */
  readonly personal?: number;
  /** True when what the session read kept the items from being saved. */
  readonly withheld?: true;
};

function assertSessionCapture(req: SessionCaptureRequest): void {
  assertCallerIds(req.sessionId, req.project);
  if (req.sessionId.trim() === '') throw new BadRequestError('session id: required');
  // A '' project would read every project's rows as its own and write user-global rows; a rewritten
  // one would split a project.
  assertCallerProject(req.project);
  if (req.texts.length > MAX_TEXTS) throw new BadRequestError(`texts: at most ${MAX_TEXTS}`);
  const sizes = req.texts.map((t) => Buffer.byteLength(t, 'utf8'));
  if (sizes.some((n) => n > MAX_TEXT_BYTES)) {
    throw new BadRequestError(`each text: at most ${MAX_TEXT_BYTES} bytes`);
  }
  if (sizes.reduce((a, b) => a + b, 0) > MAX_TOTAL_BYTES) {
    throw new BadRequestError(`texts: at most ${MAX_TOTAL_BYTES} bytes in all`);
  }
}

/**
 * Captures the session's statements into `ctx`'s tenant under the caller's project, skipping each
 * text a row the caller can see already holds. The rows take the restricted scope of what the
 * session read, or none is saved; an item that tells a personal note of the caller stays the
 * caller's. The write reads the held rows again in its own transaction, so
 * no other write lands between the dedup and the write. No console output and no process.exit.
 */
export async function captureSessionTexts(
  given: CaptureContext,
  req: SessionCaptureRequest,
): Promise<SessionCaptureResult> {
  const ctx = withEntryInfra(given);
  assertSessionCapture(req);
  const scrubbed = req.texts.map(scrubForSharing);
  // Scrubbed again after extraction: bold removal can rebuild an address or key.
  const neighbours = neighbourFinder(ctx.config);
  const extracted = scrubbedItems(
    extractFromTexts(scrubbed, undefined, undefined, neighbours),
    scrubForSharing,
  );
  // The newest items win, since the end of a session states where it landed.
  const items = extracted.slice(-MAX_ITEMS);
  if (items.length === 0) return { captured: 0, skipped: 0, rejected: 0 };
  const contents = items.flatMap((item) => [item.content, ...sidesOf(item)]);
  const { save, scope, personal } = await itemScopes(ctx, req, contents);
  if (!save) {
    log.info(
      `session capture: ${extracted.length} item(s) not saved, under the restricted scope rule`,
    );
    return { captured: 0, skipped: extracted.length, rejected: 0, withheld: true };
  }
  const twins = boldTwins(scrubbed, scrubForSharing);
  const own = new Set(personal?.items);
  const team = items
    .filter((item) => !own.has(item.content))
    .map((item) => (sidesOf(item).some((side) => own.has(side)) ? withoutSides(item) : item));
  const total = await captureInto(ctx, req, { items: team, twins, scope });
  const theirs = items.filter((item) => own.has(item.content)).map(withoutSides);
  // An empty `theirs` writes nothing, whatever the scope says.
  const kept = await captureInto(ctx, req, {
    items: theirs,
    twins,
    scope: personal?.scope ?? scope,
  });
  return {
    captured: total.captured + kept.captured,
    skipped: total.skipped + kept.skipped + extracted.length - items.length,
    rejected: total.rejected + kept.rejected,
    ...(kept.captured > 0 && { personal: kept.captured }),
  };
}

const sidesOf = ({ beside }: ExtractedItem): string[] =>
  beside ? [beside.before, beside.after].filter(Boolean) : [];

const withoutSides = (item: ExtractedItem): ExtractedItem => ({ ...item, beside: undefined });

interface CaptureGroup {
  readonly items: readonly ExtractedItem[];
  readonly twins: readonly BoldTwin[];
  readonly scope: string | null;
}

/** Writes the items that go into one scope. */
async function captureInto(
  ctx: ContextWith<'captures'>,
  req: SessionCaptureRequest,
  { items, twins, scope }: CaptureGroup,
): Promise<CaptureTally> {
  if (items.length === 0) return { captured: 0, skipped: 0, rejected: 0 };
  // The project filter is classifyOriginProject's in SQL: the caller's rows and user-global rows
  // block a copy, other projects' rows do not.
  const dedup = { tenantId: ctx.tenantId, project: projectNames(req.project), scope };
  const held = await ctx.store.captures.textsHolding(
    dedup.tenantId,
    [...items.map((i) => i.content), ...twins.map((twin) => twin.old)],
    { project: dedup.project, scope },
  );
  const { store, config } = ctx;
  const folder = { store, config, embedderFor: ctx.infra.embedderFor };
  return withDetached(ctx, (detached) =>
    captureExtractedItems(
      { store, config, embed: detachedEmbedder(folder, ctx.infra, detached) },
      {
        tenantId: ctx.tenantId,
        originProject: req.project,
        sessionId: req.sessionId,
        chatStartedAt: req.chatStartedAt,
        actor: ctx.actor.subject,
        lean: true,
        dedup,
        scope,
        now: ctx.infra.clock(),
      },
      items,
      heldKeysOf(held, twins),
    ),
  );
}
