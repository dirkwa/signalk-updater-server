import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * The signalk-server image repo is a runtime setting (Advanced tab). These
 * tests pin the two switch-side contracts that make that safe:
 *
 *   * a forward switch resolves the repo through `resolveSignalkImage()` and
 *     uses that ONE value for pull, Quadlet rewrite and prune;
 *   * a rollback (`input.image` = the last-good entry's recorded full ref)
 *     goes back to the repo it was recorded from — NOT `<current repo>:<tag>`
 *     — even after the operator changed the repo, and prunes THAT repo.
 *
 * Same seams as rolledback-report.test.ts, plus version-settings so the
 * stored override is under test control.
 */

const mockReadVersionSettings = vi.fn();
vi.mock('../src/version-settings.js', () => ({
  readVersionSettings: () => mockReadVersionSettings(),
}));

vi.mock('../src/dbus/systemd-user.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/dbus/systemd-user.js')>();
  return {
    isSafeToStop: actual.isSafeToStop,
    daemonReload: () => Promise.resolve(),
    startUnit: () => Promise.resolve(),
    stopUnitAndWait: () => Promise.resolve(),
    waitWhileActivating: () => Promise.resolve('active'),
  };
});

const mockRewriteQuadletImage = vi.fn();
const mockWriteLastGood = vi.fn();
vi.mock('../src/quadlet/rewriter.js', () => ({
  rewriteQuadletImage: (q: string, i: string) => mockRewriteQuadletImage(q, i),
  writeLastGood: (q: string, e: unknown) => mockWriteLastGood(q, e),
}));

const mockPullImage = vi.fn();
const mockTrialRun = vi.fn();
vi.mock('../src/container-ops.js', () => ({
  DEFAULT_HEALTH_TIMEOUT_MS: 180_000,
  POST_SETTLE_HEALTH_TIMEOUT_MS: 60_000,
  pollHealth: () => Promise.resolve(true),
  pullImage: (ref: string) => mockPullImage(ref),
  trialRun: (ref: string, prefix: string) => mockTrialRun(ref, prefix),
}));

const mockInspectImage = vi.fn();
vi.mock('../src/podman/client.js', () => ({
  resolveRuntime: async () => ({
    kind: 'podman',
    socketPath: '/dev/null',
    client: { getImage: (ref: string) => ({ inspect: () => mockInspectImage(ref) }) },
  }),
  safe: async (fn: () => Promise<unknown>) => {
    try {
      return { ok: true as const, value: await fn() };
    } catch (err) {
      return { ok: false as const, error: { kind: 'unknown', userMessage: String(err), raw: '' } };
    }
  },
}));
vi.mock('../src/mutex.js', () => ({
  withMutex: (_op: string, fn: () => Promise<unknown>) => fn(),
  MutexBusyError: class MutexBusyError extends Error {},
}));
vi.mock('../src/backup.js', () => ({
  preSwitchBackup: () => Promise.resolve({ taken: false, reason: 'skipped' }),
}));
vi.mock('../src/switch-progress-broker.js', () => ({ publishSwitchEvent: vi.fn() }));
vi.mock('../src/drift-client.js', () => ({ refreshDoctorDrift: vi.fn() }));
const mockPrune = vi.fn();
const mockRunningImageId = vi.fn();
vi.mock('../src/image-retention.js', () => ({
  pruneOldImagesFor: (repo: string, name: string, opts: unknown) => mockPrune(repo, name, opts),
  runningImageId: (name: string) => mockRunningImageId(name),
}));
const mockInvalidateUpdates = vi.fn();
vi.mock('../src/update-checker.js', () => ({ invalidate: () => mockInvalidateUpdates() }));
const mockRecordImageSource = vi.fn();
const mockRecordImageSourceForRef = vi.fn();
vi.mock('../src/image-source.js', () => ({
  recordImageSource: (q: string, rec: unknown) => mockRecordImageSource(q, rec),
  recordImageSourceForRef: (q: string, ref: string) => mockRecordImageSourceForRef(q, ref),
}));
vi.mock('../src/last-outcome.js', () => ({ recordOutcome: vi.fn() }));
vi.mock('../src/signalk-url-resolver.js', () => ({
  resolveSignalkHealthUrl: () => Promise.resolve('http://127.0.0.1/signalk'),
  resolveDoctorHealthUrl: () => Promise.resolve('http://127.0.0.1:3004/api/health'),
}));

const { performSwitch } = await import('../src/switch-service.js');

const FORK = 'ghcr.io/fork/signalk-server';
const DIRKWA = 'ghcr.io/dirkwa/signalk-server';
const prevSignalkImage = process.env.SIGNALK_IMAGE;

afterEach(() => {
  if (prevSignalkImage === undefined) delete process.env.SIGNALK_IMAGE;
  else process.env.SIGNALK_IMAGE = prevSignalkImage;
});

beforeEach(() => {
  for (const m of [
    mockReadVersionSettings,
    mockRewriteQuadletImage,
    mockWriteLastGood,
    mockPullImage,
    mockTrialRun,
    mockPrune,
    mockInspectImage,
    mockRecordImageSource,
    mockRecordImageSourceForRef,
    mockInvalidateUpdates,
  ]) {
    m.mockReset();
  }
  mockInspectImage.mockResolvedValue({ Id: 'sha256:local' });
  mockRecordImageSource.mockResolvedValue(undefined);
  mockRecordImageSourceForRef.mockResolvedValue(undefined);
  delete process.env.SIGNALK_IMAGE;
  mockReadVersionSettings.mockResolvedValue({
    showBeta: false,
    showMaster: false,
    imageRepo: FORK,
  });
  mockPullImage.mockResolvedValue({ ok: true });
  mockTrialRun.mockResolvedValue({ ok: true });
  mockWriteLastGood.mockResolvedValue(undefined);
  mockPrune.mockResolvedValue({ removed: [] });
});

describe('performSwitch — image repo setting', () => {
  it('pulls, rewrites and prunes with the configured repo on a forward switch', async () => {
    // Quadlet was on the dirkwa repo → cross-repo switch.
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${DIRKWA}:dirkwa-old`,
      snapshotPath: '/s',
    });

    const result = await performSwitch({ tag: 'v2.24.0' });

    expect(result.ok).toBe(true);
    expect(mockPullImage).toHaveBeenCalledWith(`${FORK}:v2.24.0`);
    expect(mockTrialRun).toHaveBeenCalledWith(`${FORK}:v2.24.0`, expect.any(String));
    expect(mockRewriteQuadletImage).toHaveBeenCalledWith(
      'signalk-server.container',
      `${FORK}:v2.24.0`,
    );
    expect(mockWriteLastGood).toHaveBeenCalledWith(
      'signalk-server.container',
      expect.objectContaining({ tag: 'v2.24.0', image: `${FORK}:v2.24.0` }),
    );
    // The first prune targets the repo we switched TO; the previous
    // (other-repo) tag can't be expressed as a protectTag of this repo.
    expect(mockPrune).toHaveBeenCalledTimes(2);
    const [repo, name, opts] = mockPrune.mock.calls[0] as [
      string,
      string,
      { protectTags: string[]; rollingTags: string[] },
    ];
    expect(repo).toBe(FORK);
    expect(name).toBe('signalk-server');
    expect(opts.protectTags).not.toContain('dirkwa-old');
    expect(opts.rollingTags).toEqual(['master', 'beta']);
    // The second reclaims the old repo with the same retention, keeping the
    // image switched away from as the rollback target.
    expect(mockPrune.mock.calls[1]).toEqual([
      DIRKWA,
      'signalk-server',
      {
        rollingTags: ['master', 'beta'],
        protectTags: ['dirkwa-old'],
        protectIds: [],
        keepAllRollingTags: true,
      },
    ]);
  });

  it('protects a same-repo previous ref written without the registry host', async () => {
    mockReadVersionSettings.mockResolvedValue({
      showBeta: false,
      showMaster: false,
      imageRepo: null,
    });
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: 'dirkwa/signalk-server:dirkwa',
      snapshotPath: '/s',
    });

    await performSwitch({ tag: 'dirkwa-new' });

    expect(mockPrune).toHaveBeenCalledTimes(1);
    const [repo, , opts] = mockPrune.mock.calls[0] as [string, string, { protectTags: string[] }];
    expect(repo).toBe(DIRKWA);
    expect(opts.protectTags).toEqual(['dirkwa']);
  });

  it('leaves the old repo alone on a switch to a local image file', async () => {
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${DIRKWA}:dirkwa-old`,
      snapshotPath: '/s',
    });

    const result = await performSwitch({
      tag: '2.24.0',
      image: `${FORK}:2.24.0`,
      skipPull: true,
      source: { kind: 'archive', name: 'sk.tar', mtimeMs: 1234 },
    });

    expect(result.ok).toBe(true);
    expect(mockPrune).toHaveBeenCalledTimes(1);
    expect(mockPrune.mock.calls[0]?.[0]).toBe(FORK);
  });

  it('leaves the old repo alone when its ref names no tag', async () => {
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${DIRKWA}@sha256:${'a'.repeat(64)}`,
      snapshotPath: '/s',
    });

    await performSwitch({ tag: 'v2.24.0' });

    expect(mockPrune).toHaveBeenCalledTimes(1);
    expect(mockPrune.mock.calls[0]?.[0]).toBe(FORK);
  });

  it('protects the image it replaced by id, read before the pull', async () => {
    mockRunningImageId.mockResolvedValueOnce('sha256:REPLACED');
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${DIRKWA}:dirkwa-old`,
      snapshotPath: '/s',
    });

    await performSwitch({ tag: 'v2.24.0' });

    expect(mockRunningImageId).toHaveBeenCalledWith('signalk-server');
    expect(mockRunningImageId.mock.invocationCallOrder[0]).toBeLessThan(
      mockPullImage.mock.invocationCallOrder[0] ?? 0,
    );
    for (const [, , opts] of mockPrune.mock.calls as [
      string,
      string,
      { protectIds: string[]; keepAllRollingTags: boolean },
    ][]) {
      expect(opts.protectIds).toEqual(['sha256:REPLACED']);
      expect(opts.keepAllRollingTags).toBe(false);
    }
    expect(mockPrune).toHaveBeenCalledTimes(2);
  });

  it('protects the previous tag when the switch stays inside one repo', async () => {
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${FORK}:v2.23.1`,
      snapshotPath: '/s',
    });

    await performSwitch({ tag: 'v2.24.0' });

    const [repo, , opts] = mockPrune.mock.calls[0] as [string, string, { protectTags: string[] }];
    expect(repo).toBe(FORK);
    expect(opts.protectTags).toContain('v2.23.1');
    expect(mockPrune).toHaveBeenCalledTimes(1);
  });

  it('rollback honours the recorded full ref, not <current repo>:<tag>', async () => {
    // Operator has switched to the fork; the last-good entry was recorded
    // back when the box ran dirkwa. The rollback route hands us that ref.
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${FORK}:v2.24.0`,
      snapshotPath: '/s',
    });

    const result = await performSwitch({
      tag: 'dirkwa-old',
      image: `${DIRKWA}:dirkwa-old`,
      skipBackup: true,
    });

    expect(result.ok).toBe(true);
    expect(mockPullImage).toHaveBeenCalledWith(`${DIRKWA}:dirkwa-old`);
    expect(mockRewriteQuadletImage).toHaveBeenCalledWith(
      'signalk-server.container',
      `${DIRKWA}:dirkwa-old`,
    );
    // The setting still says fork, but the ref we actually wrote wins for
    // the prune too. The fork repo keeps the image rolled back from.
    expect(mockPrune.mock.calls[0]?.[0]).toBe(DIRKWA);
    expect(mockPrune.mock.calls[1]).toEqual([
      FORK,
      'signalk-server',
      {
        rollingTags: ['master', 'beta'],
        protectTags: ['v2.24.0'],
        protectIds: [],
        keepAllRollingTags: true,
      },
    ]);
    expect(mockPullImage).not.toHaveBeenCalledWith(`${FORK}:dirkwa-old`);
    // Provenance for an internally supplied ref is looked up per ref, so an
    // archive-sourced ref rolled back to stays archive-sourced.
    expect(mockRecordImageSourceForRef).toHaveBeenCalledWith(
      'signalk-server.container',
      `${DIRKWA}:dirkwa-old`,
    );
    expect(mockRecordImageSource).not.toHaveBeenCalled();
  });

  it('falls back to the built-in repo when no setting is stored', async () => {
    mockReadVersionSettings.mockResolvedValue({
      showBeta: false,
      showMaster: false,
      imageRepo: null,
    });
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${DIRKWA}:dirkwa-old`,
      snapshotPath: '/s',
    });

    await performSwitch({ tag: 'dirkwa-new' });

    expect(mockPullImage).toHaveBeenCalledWith(`${DIRKWA}:dirkwa-new`);
    const [, , opts] = mockPrune.mock.calls[0] as [string, string, { protectTags: string[] }];
    expect(opts.protectTags).toContain('dirkwa-old');
  });

  it('records registry provenance after a normal switch', async () => {
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${FORK}:v2.23.1`,
      snapshotPath: '/s',
    });
    await performSwitch({ tag: 'v2.24.0' });
    expect(mockRecordImageSource).toHaveBeenCalledWith('signalk-server.container', {
      ref: `${FORK}:v2.24.0`,
      source: 'registry',
    });
  });

  it('skipPull: never pulls, confirms the local image, records archive provenance', async () => {
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${DIRKWA}:dirkwa-old`,
      snapshotPath: '/s',
    });
    const result = await performSwitch({
      tag: '2.24.0',
      image: `${DIRKWA}:2.24.0`,
      skipPull: true,
      source: { kind: 'archive', name: 'sk.tar', mtimeMs: 1234 },
    });
    expect(result.ok).toBe(true);
    expect(mockPullImage).not.toHaveBeenCalled();
    expect(mockInspectImage).toHaveBeenCalledWith(`${DIRKWA}:2.24.0`);
    expect(mockTrialRun).toHaveBeenCalledWith(`${DIRKWA}:2.24.0`, expect.any(String));
    expect(mockRewriteQuadletImage).toHaveBeenCalledWith(
      'signalk-server.container',
      `${DIRKWA}:2.24.0`,
    );
    expect(mockRecordImageSource).toHaveBeenCalledWith('signalk-server.container', {
      ref: `${DIRKWA}:2.24.0`,
      source: 'archive',
      archive: 'sk.tar',
      archiveMtimeMs: 1234,
    });
  });

  it('skipPull: fails cleanly (no rewrite) when the image is not in the local store', async () => {
    mockInspectImage.mockRejectedValue(new Error('no such image'));
    const result = await performSwitch({ tag: '9.9.9', image: `${DIRKWA}:9.9.9`, skipPull: true });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not in local store/);
    expect(mockRewriteQuadletImage).not.toHaveBeenCalled();
    expect(mockPullImage).not.toHaveBeenCalled();
  });
});

describe('performSwitch — update-check cache', () => {
  // /api/updates/available caches an imageState computed against the image
  // the switch replaces; without a refresh it keeps reporting
  // 'pull-available' for a container that now runs the newest image.
  it('clears it after a successful switch', async () => {
    mockRewriteQuadletImage.mockResolvedValue({
      previousImage: `${FORK}:dirkwa-old`,
      snapshotPath: '/s',
    });

    const result = await performSwitch({ tag: 'dirkwa-new' });

    expect(result.ok).toBe(true);
    expect(mockInvalidateUpdates).toHaveBeenCalledTimes(1);
  });

  it('leaves it alone when the switch fails before the image changes', async () => {
    mockPullImage.mockResolvedValue({ ok: false, error: 'registry unreachable' });

    const result = await performSwitch({ tag: 'dirkwa-new' });

    expect(result.ok).toBe(false);
    expect(mockInvalidateUpdates).not.toHaveBeenCalled();
  });
});
