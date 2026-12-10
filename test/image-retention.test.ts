import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the dockerode-shaped client seam (same as image-drift.test.ts /
// runtime-version.test.ts): pruneOldImagesFor only touches resolveRuntime()
// and safe(), so a fake client + pass-through safe() drives every path.
const mockResolveRuntime = vi.fn();
const mockSafe = vi.fn();
vi.mock('../src/podman/client.js', () => ({
  resolveRuntime: () => mockResolveRuntime(),
  safe: (fn: () => Promise<unknown>) => mockSafe(fn),
}));

import { localImageId, pruneOldImagesFor } from '../src/image-retention.js';

const PREFIX = 'ghcr.io/dirkwa/signalk-updater-server';

interface ImageRow {
  Id: string;
  RepoTags: string[];
  Created: number;
}

/**
 * Build a dockerode-shaped client.
 * @param images   listImages() payload.
 * @param runningImageId the running container's resolved image id (or undefined to fail inspect).
 * @param removed  collector that records every getImage(ref).remove() call.
 * @param startRef the ref the running container was created from (`Config.Image`).
 */
function makeClient(
  images: ImageRow[],
  runningImageId: string | undefined,
  removed: string[],
  failRemoveFor: Set<string> = new Set(),
  startRef?: string,
) {
  return {
    listImages: async () => images,
    getContainer: (_name: string) => ({
      inspect: async () => {
        if (runningImageId === undefined) throw new Error('no such container');
        return { Image: runningImageId, Config: { Image: startRef } };
      },
    }),
    getImage: (ref: string) => ({
      remove: async () => {
        if (failRemoveFor.has(ref)) throw new Error(`locked: ${ref}`);
        removed.push(ref);
        return [{ Untagged: ref }];
      },
    }),
  };
}

beforeEach(() => {
  mockResolveRuntime.mockReset();
  mockSafe.mockReset();
  // safe() forwards through, surfacing thrown errors as !ok (matches real impl).
  mockSafe.mockImplementation(async (fn: () => Promise<unknown>) => {
    try {
      return { ok: true as const, value: await fn() };
    } catch (err) {
      return { ok: false as const, error: { kind: 'unknown', userMessage: String(err), raw: '' } };
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pruneOldImagesFor', () => {
  it('keeps running + :latest + previous semver; removes the rest', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:NEW', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:PREV', RepoTags: [`${PREFIX}:0.6.25`], Created: 400 },
      { Id: 'sha256:OLD1', RepoTags: [`${PREFIX}:0.6.23`], Created: 300 },
      { Id: 'sha256:OLD2', RepoTags: [`${PREFIX}:0.6.19`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:NEW', removed),
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 1,
      protectTags: ['latest', 'beta'],
    });

    // NEW (running + :latest) and PREV (keep=1 newest-other semver) protected.
    expect(r.removed.sort()).toEqual([`${PREFIX}:0.6.19`, `${PREFIX}:0.6.23`]);
    expect(removed.sort()).toEqual([`${PREFIX}:0.6.19`, `${PREFIX}:0.6.23`]);
    expect(r.kept).toEqual(
      expect.arrayContaining([`${PREFIX}:0.6.27`, `${PREFIX}:latest`, `${PREFIX}:0.6.25`]),
    );
  });

  it('never removes a tag that shares an image id with a protected tag', async () => {
    const removed: string[] = [];
    // :0.6.27 and :latest are the SAME image id — removing :0.6.27 must not happen.
    const images: ImageRow[] = [
      { Id: 'sha256:NEW', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:0.6.20`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:NEW', removed),
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 0, // even with keep=0, the shared id is protected via running + :latest
      protectTags: ['latest'],
    });

    expect(removed).toEqual([`${PREFIX}:0.6.20`]);
    expect(r.removed).toEqual([`${PREFIX}:0.6.20`]);
    expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:0.6.27`, `${PREFIX}:latest`]));
  });

  it('keep=1 retains exactly the immediately-previous semver', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:A', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:B', RepoTags: [`${PREFIX}:0.6.25`], Created: 400 },
      { Id: 'sha256:C', RepoTags: [`${PREFIX}:0.6.23`], Created: 300 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:A', removed),
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 1,
      protectTags: ['latest'],
    });

    expect(r.removed).toEqual([`${PREFIX}:0.6.23`]);
    expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:0.6.25`]));
  });

  it('protectTags keeps non-semver rolling tags and they do not consume the semver keep budget', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:MASTER', RepoTags: [`${PREFIX}:master`], Created: 450 },
      { Id: 'sha256:PREV', RepoTags: [`${PREFIX}:0.6.25`], Created: 400 },
      { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:0.6.20`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:RUN', removed),
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 1,
      protectTags: ['latest', 'master'],
    });

    // master kept by protectTags; 0.6.25 kept as keep=1 previous; 0.6.20 removed.
    expect(r.removed).toEqual([`${PREFIX}:0.6.20`]);
    expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:master`, `${PREFIX}:0.6.25`]));
  });

  it('a remove() failure on one image does not abort the rest and never throws', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:LOCKED', RepoTags: [`${PREFIX}:0.6.23`], Created: 300 },
      { Id: 'sha256:FREE', RepoTags: [`${PREFIX}:0.6.19`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:RUN', removed, new Set([`${PREFIX}:0.6.23`])),
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 0,
      protectTags: ['latest'],
    });

    expect(r.removed).toEqual([`${PREFIX}:0.6.19`]);
    expect(r.skipped).toEqual([`${PREFIX}:0.6.23`]);
    expect(removed).toEqual([`${PREFIX}:0.6.19`]);
  });

  it('no runtime → clean no-op', async () => {
    mockResolveRuntime.mockResolvedValue(null);
    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server');
    expect(r).toEqual({ removed: [], kept: [], skipped: [] });
  });

  it('protects :latest and :dirkwa when the running container cannot be inspected', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:L', RepoTags: [`${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:D', RepoTags: [`${PREFIX}:dirkwa`], Created: 480 },
      { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:0.6.20`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, undefined, removed), // inspect throws, no opts
    });

    // Bare call — keep defaults to 1, protectTags defaults to {latest,dirkwa}.
    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server');

    // Without the start ref, latest + dirkwa may be what runs, so neither is
    // removed; keep=1 retains the single old semver too.
    expect(r.removed).toEqual([]);
    expect(removed).toEqual([]);
    expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:latest`, `${PREFIX}:dirkwa`]));
  });

  it('matches bare and ghcr-prefixed repos, and leaves other repos untouched', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      // bare form (no ghcr.io/) of the same repo — must still be matched + reaped
      { Id: 'sha256:BARE', RepoTags: ['dirkwa/signalk-updater-server:0.6.20'], Created: 200 },
      // a different repo entirely — must be left alone
      { Id: 'sha256:OTHER', RepoTags: ['ghcr.io/dirkwa/signalk-server:v2.27.0'], Created: 100 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:RUN', removed),
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 0,
      protectTags: ['latest'],
    });

    expect(removed).toEqual(['dirkwa/signalk-updater-server:0.6.20']);
    expect(r.removed).toEqual(['dirkwa/signalk-updater-server:0.6.20']);
  });

  it('if the running container cannot be inspected, still protects :latest + the keep window', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:NEW', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:PREV', RepoTags: [`${PREFIX}:0.6.25`], Created: 400 },
      { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:0.6.20`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, undefined, removed), // inspect throws
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 1,
      protectTags: ['latest'],
    });

    // No running id, but :latest's id is protected (covers 0.6.27, shared id),
    // and keep=1 protects the newest UNPROTECTED semver (0.6.25). Only the
    // older 0.6.20 is removed. No throw despite the failed inspect.
    expect(r.removed).toEqual([`${PREFIX}:0.6.20`]);
    expect(r.kept).toEqual(
      expect.arrayContaining([`${PREFIX}:latest`, `${PREFIX}:0.6.27`, `${PREFIX}:0.6.25`]),
    );
  });

  it('an explicit protectTag keeps a non-newest version (the downgrade rollback target)', async () => {
    const removed: string[] = [];
    // Running 0.6.25 (a DOWNGRADE), but 0.6.30 sits locally unran. The just-
    // replaced 0.6.27 is the rollback target — keep=1 alone would keep 0.6.30
    // (newest) and delete 0.6.27. Passing 0.6.27 as a protectTag saves it.
    const images: ImageRow[] = [
      { Id: 'sha256:NEWEST', RepoTags: [`${PREFIX}:0.6.30`], Created: 600 },
      { Id: 'sha256:PREV', RepoTags: [`${PREFIX}:0.6.27`], Created: 500 },
      { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:0.6.25`, `${PREFIX}:latest`], Created: 480 },
      { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:0.6.20`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:RUN', removed),
    });

    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', {
      keep: 1,
      protectTags: ['0.6.27'], // the just-replaced tag
    });

    // Running (0.6.25/latest) protected; 0.6.27 protected explicitly; keep=1
    // protects newest unprotected semver (0.6.30); only 0.6.20 removed.
    expect(r.removed).toEqual([`${PREFIX}:0.6.20`]);
    expect(r.kept).toEqual(
      expect.arrayContaining([`${PREFIX}:0.6.27`, `${PREFIX}:0.6.30`, `${PREFIX}:0.6.25`]),
    );
  });

  it('an invalid keep (negative) falls back to 1 rather than reaping all rollback versions', async () => {
    const removed: string[] = [];
    const images: ImageRow[] = [
      { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:0.6.27`, `${PREFIX}:latest`], Created: 500 },
      { Id: 'sha256:PREV', RepoTags: [`${PREFIX}:0.6.25`], Created: 400 },
      { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:0.6.20`], Created: 200 },
    ];
    mockResolveRuntime.mockResolvedValue({
      client: makeClient(images, 'sha256:RUN', removed),
    });

    // keep=-1 would skip the rollback loop entirely; the guard clamps it to 1,
    // so 0.6.25 (the previous version) is still protected.
    const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', { keep: -1 });

    expect(r.removed).toEqual([`${PREFIX}:0.6.20`]);
    expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:0.6.25`]));
  });

  describe('rolling tags', () => {
    it('removes a :latest left on an old image once the container runs another tag', async () => {
      const removed: string[] = [];
      const images: ImageRow[] = [
        { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:1.2.2`], Created: 500 },
        { Id: 'sha256:PREV', RepoTags: [`${PREFIX}:1.2.1`], Created: 400 },
        { Id: 'sha256:STALE', RepoTags: [`${PREFIX}:latest`], Created: 300 },
      ];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:RUN', removed, new Set(), `${PREFIX}:1.2.2`),
      });

      const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server');

      expect(r.removed).toEqual([`${PREFIX}:latest`]);
      expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:1.2.2`, `${PREFIX}:1.2.1`]));
    });

    it('keeps the rolling tag the container was started from, even after a pull moved it', async () => {
      const removed: string[] = [];
      const images: ImageRow[] = [
        // :latest re-pulled onto a newer image the container does not run yet
        { Id: 'sha256:PULLED', RepoTags: [`${PREFIX}:latest`], Created: 600 },
        { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:1.2.2`], Created: 500 },
      ];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:RUN', removed, new Set(), `${PREFIX}:latest`),
      });

      const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', { keep: 0 });

      expect(removed).toEqual([]);
      expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:latest`, `${PREFIX}:1.2.2`]));
    });

    it('reads a start ref without a tag as :latest, and ignores a digest suffix', async () => {
      const images: ImageRow[] = [
        { Id: 'sha256:PULLED', RepoTags: [`${PREFIX}:latest`], Created: 600 },
        { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:1.2.2`], Created: 500 },
        { Id: 'sha256:D', RepoTags: [`${PREFIX}:dirkwa`], Created: 400 },
      ];
      for (const startRef of [PREFIX, `${PREFIX}:latest@sha256:${'b'.repeat(64)}`]) {
        const removed: string[] = [];
        mockResolveRuntime.mockResolvedValue({
          client: makeClient(images, 'sha256:RUN', removed, new Set(), startRef),
        });
        const r = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', { keep: 0 });
        expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:latest`]));
        expect(removed).toEqual([`${PREFIX}:dirkwa`]);
      }
    });

    it('matches a start ref written without the registry host, and ignores an image id', async () => {
      const images: ImageRow[] = [
        { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:latest`], Created: 500 },
        { Id: 'sha256:D', RepoTags: [`${PREFIX}:dirkwa`], Created: 400 },
      ];

      const bare: string[] = [];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(
          images,
          'sha256:OTHER',
          bare,
          new Set(),
          'dirkwa/signalk-updater-server:dirkwa',
        ),
      });
      const fromBare = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', { keep: 0 });
      expect(fromBare.kept).toEqual([`${PREFIX}:dirkwa`]);

      const byId: string[] = [];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:RUN', byId, new Set(), `sha256:${'c'.repeat(64)}`),
      });
      const fromId = await pruneOldImagesFor(PREFIX, 'signalk-updater-server', { keep: 0 });
      // Started from an id, the container uses no rolling tag; its own image
      // stays by id.
      expect(byId).toEqual([`${PREFIX}:dirkwa`]);
      expect(fromId.kept).toEqual([`${PREFIX}:latest`]);
    });

    it('treats rollingTags like :latest: removed when stale, kept when the start ref is unknown', async () => {
      const images: ImageRow[] = [
        { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:dirkwa-new`], Created: 500 },
        { Id: 'sha256:MASTER', RepoTags: [`${PREFIX}:master`], Created: 300 },
      ];

      const removed: string[] = [];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:RUN', removed, new Set(), `${PREFIX}:dirkwa-new`),
      });
      const stale = await pruneOldImagesFor(PREFIX, 'signalk-server', {
        rollingTags: ['master'],
      });
      expect(stale.removed).toEqual([`${PREFIX}:master`]);

      const kept: string[] = [];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:RUN', kept), // no Config.Image
      });
      const unknown = await pruneOldImagesFor(PREFIX, 'signalk-server', {
        rollingTags: ['master'],
      });
      expect(kept).toEqual([]);
      expect(unknown.kept).toEqual(expect.arrayContaining([`${PREFIX}:master`]));
    });

    it('keeps an explicitly protected tag even when it is a rolling tag nobody runs', async () => {
      const removed: string[] = [];
      const images: ImageRow[] = [
        { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:dirkwa-new`], Created: 500 },
        { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:dirkwa`], Created: 300 },
      ];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:RUN', removed, new Set(), `${PREFIX}:dirkwa-new`),
      });

      // A switch away from :dirkwa passes it as the rollback target.
      const r = await pruneOldImagesFor(PREFIX, 'signalk-server', { protectTags: ['dirkwa'] });

      expect(removed).toEqual([]);
      expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:dirkwa`]));
    });

    it('keeps a protected id whose rolling tag a pull moved elsewhere', async () => {
      const removed: string[] = [];
      const images: ImageRow[] = [
        // the new :latest the switch pulled, now running
        { Id: 'sha256:NEW', RepoTags: [`${PREFIX}:latest`], Created: 600 },
        // the replaced image, left with only its stale :dirkwa tag
        { Id: 'sha256:REPLACED', RepoTags: [`${PREFIX}:dirkwa`], Created: 500 },
        { Id: 'sha256:OLDER', RepoTags: [`${PREFIX}:dirkwa-older`], Created: 400 },
      ];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:NEW', removed, new Set(), `${PREFIX}:latest`),
      });

      const r = await pruneOldImagesFor(PREFIX, 'signalk-server', {
        protectTags: ['latest'],
        protectIds: ['sha256:REPLACED'],
      });

      expect(removed).toEqual([`${PREFIX}:dirkwa-older`]);
      expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:dirkwa`]));
    });

    it('keeps every rolling tag when asked to, as for an unknown replaced image', async () => {
      const removed: string[] = [];
      const images: ImageRow[] = [
        { Id: 'sha256:NEW', RepoTags: [`${PREFIX}:latest`], Created: 600 },
        { Id: 'sha256:OLD', RepoTags: [`${PREFIX}:dirkwa`], Created: 500 },
      ];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:NEW', removed, new Set(), `${PREFIX}:latest`),
      });

      const r = await pruneOldImagesFor(PREFIX, 'signalk-server', { keepAllRollingTags: true });

      expect(removed).toEqual([]);
      expect(r.kept).toEqual(expect.arrayContaining([`${PREFIX}:dirkwa`]));
    });

    it('removes the rolling tags of a repo the container no longer runs from', async () => {
      const OLD_REPO = 'ghcr.io/signalk/signalk-server';
      const removed: string[] = [];
      const images: ImageRow[] = [
        { Id: 'sha256:RUN', RepoTags: [`${PREFIX}:dirkwa-new`], Created: 500 },
        { Id: 'sha256:OLDPREV', RepoTags: [`${OLD_REPO}:v2.34.0`], Created: 400 },
        {
          Id: 'sha256:OLDMASTER',
          RepoTags: [`${OLD_REPO}:master`, `${OLD_REPO}:latest`],
          Created: 300,
        },
      ];
      mockResolveRuntime.mockResolvedValue({
        client: makeClient(images, 'sha256:RUN', removed, new Set(), `${PREFIX}:dirkwa-new`),
      });

      const r = await pruneOldImagesFor(OLD_REPO, 'signalk-server', {
        keep: 0,
        protectTags: ['v2.34.0'],
      });

      expect(r.removed).toEqual(
        expect.arrayContaining([`${OLD_REPO}:master`, `${OLD_REPO}:latest`]),
      );
      expect(r.kept).toEqual([`${OLD_REPO}:v2.34.0`]);
    });
  });

  describe('localImageId', () => {
    function imageClient(inspect: () => Promise<unknown>) {
      return { getImage: (_ref: string) => ({ inspect }) };
    }

    it('returns the id of the image a ref names', async () => {
      mockResolveRuntime.mockResolvedValue({
        client: imageClient(async () => ({ Id: 'sha256:PINNED' })),
      });
      expect(await localImageId(`${PREFIX}@sha256:${'d'.repeat(64)}`)).toBe('sha256:PINNED');
    });

    it('returns undefined when the store has no such image', async () => {
      mockResolveRuntime.mockResolvedValue({ client: imageClient(async () => ({})) });
      mockSafe.mockResolvedValueOnce({
        ok: false,
        error: { kind: 'not-found', userMessage: 'no such image', raw: '' },
      });
      expect(await localImageId(`${PREFIX}:1.2.1`)).toBeUndefined();
    });

    it('throws on any other failure, so the caller does not prune without it', async () => {
      mockResolveRuntime.mockResolvedValue({ client: imageClient(async () => ({})) });
      mockSafe.mockResolvedValueOnce({
        ok: false,
        error: { kind: 'unknown', userMessage: 'socket hung up', raw: '' },
      });
      await expect(localImageId(`${PREFIX}:1.2.1`)).rejects.toThrow('socket hung up');
    });

    it('throws when the image exists but reports no id', async () => {
      for (const inspect of [{}, { Id: '' }]) {
        mockResolveRuntime.mockResolvedValue({ client: imageClient(async () => inspect) });
        await expect(localImageId(`${PREFIX}@sha256:${'d'.repeat(64)}`)).rejects.toThrow(
          'reported no id',
        );
      }
    });
  });
});
