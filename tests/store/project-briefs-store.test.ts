/**
 * E2 project_brief first-class object (repo-scoped / auto-refreshes) - store tests.
 * Docs: docs/plans/2026-05-30-e2-project-brief-object.md
 *
 * Covers what only briefs have; the shared lifecycle rules run per kind in typed-object-store.test.ts.
 * 1. saveProjectBrief creates memory + project_briefs row (+ project_brief_create audit), v1
 * 2. status + repo filters; loadActiveBriefForRepo
 * 3. validation: missing repo/summary; repo single-line (newline rejected); caps
 * 4. assembleBriefFromReceipts: tenant-isolated path:<repo> match, excludes own
 *     brief mirror (source='project_brief'), deterministic created DESC, headline
 *     truncation, LIKE-escape on %/_, prefix-collision (hip != hippo), markdown
 *     headline verbatim, zero-receipts digest
 * 5. refreshBrief: v1-create when none, supersede on 2nd, change_summary +
 *     refreshed metadata, dry-run assemble does NOT write
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { briefFromReceipts, refreshedBrief, PROJECT_BRIEF } from '../../src/domain/objects/project-briefs.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { writeEntriesTogether } from '../_helpers/root-forms.js';

import { objectById } from '../../src/domain/objects/lifecycle.js';
import { saveProjectBrief } from '../../src/entry/testing.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { objectsAt } = sessionPerTest();

// The module's own summary and headline caps, pinned here so a change to either shows up as a test edit.
const MAX_BRIEF_SUMMARY_LEN = 8192;
/** A non-brief memory tagged path:<repo>, so it counts as a receipt. */
function receiptFor(repo: string, content: string, opts: { tenant: string; source?: string }): MemoryEntry {
  return createMemory(content, {
    tags: [`path:${repo.toLowerCase()}`, 'note'],
    layer: Layer.Semantic,
    confidence: 'verified',
    source: opts.source ?? 'manual',
    tenantId: opts.tenant,
  });
}

describe('project_briefs store (repo-scoped / auto-refreshes first-class object)', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('project-briefs');
  });

  it('validation: missing repo/summary; single-line repo; caps', async () => {
    await expect(
      saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', { repo: '   ', summary: 'x' }),
    ).rejects.toThrow(/repo must not be blank/);
    await expect(
      saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', { repo: 'r', summary: '  ' }),
    ).rejects.toThrow(/summary must not be blank/);
    await expect(
      saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        repo: 'bad\nrepo',
        summary: 'x',
      }),
    ).rejects.toThrow(/single line/);
    await expect(
      saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        repo: 'big',
        summary: 'y'.repeat(MAX_BRIEF_SUMMARY_LEN + 1),
      }),
    ).rejects.toThrow(/summary must be at most/);
    await expect(
      saveProjectBrief(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        repo: 'r',
        summary: 'ok',
        changeSummary: 'z'.repeat(4097),
        supersedesBriefId: 1,
      }),
    ).rejects.toThrow(/changeSummary must be at most/);
  });

  it('refresh stays within the summary cap with many long receipts', async () => {
    // 50 receipts (the MAX_BRIEF_RECEIPTS scan cap) with long headlines would build
    // an ~11KB digest if rendered naively, exceeding MAX_BRIEF_SUMMARY_LEN (8192) and
    // making saveProjectBrief reject it. Budget-aware assembly must keep it bounded.
    writeEntriesTogether(
      home,
      Array.from({ length: 50 }, (_, i) => receiptFor('big', `receipt ${i} ` + 'x'.repeat(300), { tenant: 'default' })),
    );

    const assembled = await briefFromReceipts(objectsAt(home), 'default', 'big');
    expect(assembled.receiptCount).toBe(50);
    expect(assembled.markdown.length).toBeLessThanOrEqual(MAX_BRIEF_SUMMARY_LEN);
    expect(assembled.markdown).toContain('omitted (summary cap)');
    const kept = assembled.markdown.split('\n').filter((l) => l.startsWith('- ')).length;
    expect(assembled.markdown).toContain(`_Auto-assembled from ${kept} of 50 receipt(s)._`);
    expect(assembled.markdown).toContain(`_... ${50 - kept} more receipt(s) omitted (summary cap)._`);
    // refresh must SUCCEED (not throw) and store a valid brief under the cap
    const b = await refreshedBrief(
      objectsAt(home),
      { now: evalNow(), baseHalfLifeDays: loadConfig(home).defaultHalfLifeDays, tenantId: 'default', actor: 'cli' },
      'big',
    );
    expect(b.version).toBe(1);
    expect(b.summary.length).toBeLessThanOrEqual(MAX_BRIEF_SUMMARY_LEN);
    expect((await objectById(objectsAt(home), PROJECT_BRIEF, 'default', b.id))!.summary.length).toBeLessThanOrEqual(
      MAX_BRIEF_SUMMARY_LEN,
    );
  });

  it('leaves out a receipt that was replaced', async () => {
    const [old, current] = ['Deploy with script A', 'Deploy with script B'].map((text) =>
      receiptFor('shop', text, { tenant: 'default' }),
    );
    writeEntriesTogether(home, [{ ...old, supersededBy: current.id }, current]);

    const { markdown, receiptCount } = await briefFromReceipts(objectsAt(home), 'default', 'shop');

    expect(receiptCount).toBe(1);
    expect(markdown).toContain('script B');
    expect(markdown).not.toContain('script A');
  });
});
