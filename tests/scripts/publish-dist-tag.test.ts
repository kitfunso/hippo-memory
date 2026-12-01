/** npm 11 refuses to publish below `latest` without --tag, so a backport
 *  needs the right maint-<major>.<minor> tag. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { distTagFor, fetchLatest } from '../../scripts/publish-dist-tag.mjs';

describe('distTagFor', () => {
  it.each([
    ['publishes a version newer than latest as latest', '1.48.0', '1.47.0', 'latest'],
    ['routes a patch on an older minor to its maint tag', '1.47.1', '1.48.0', 'maint-1.47'],
    [
      'routes a same-version republish to its maint tag (npm refuses the republish anyway)',
      '1.48.0',
      '1.48.0',
      'maint-1.48',
    ],
    ['sends a prerelease to next regardless of latest', '2.0.0-rc.1', '1.48.0', 'next'],
    ['compares major.minor.patch numerically, not as strings', '1.10.0', '1.9.9', 'latest'],
    ['publishes a release over its own prerelease left on latest', '2.0.0', '2.0.0-rc.1', 'latest'],
    ['keeps an older line on its maint tag when latest is a newer prerelease', '1.9.0', '2.0.0-rc.1', 'maint-1.9'],
  ] as const)('%s', (_title, version, latest, expected) => {
    expect(distTagFor(version, latest)).toBe(expected);
  });

  it('throws on a version that is not x.y.z[-pre]', () => {
    expect(() => distTagFor('not-a-version', '1.0.0')).toThrow();
  });
});

describe('fetchLatest', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fails closed on a 404, so a backport never goes out as latest', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404, statusText: 'Not Found' }));
    await expect(fetchLatest()).rejects.toThrow(/404/);
  });

  it('fails closed when the registry has no latest tag', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ next: '2.0.0-rc.1' }));
    await expect(fetchLatest()).rejects.toThrow(/no latest/);
  });

  it('returns the latest tag', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ latest: '1.52.2' }));
    await expect(fetchLatest()).resolves.toBe('1.52.2');
  });
});
