import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, utimes, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const QUADLET = 'signalk-updater-server.container';
let dataDir: string;
let newestSnapshotImageRef: (quadletName: string) => Promise<string | null>;

async function snapshot(name: string, image: string | null, ageS: number): Promise<void> {
  const path = join(dataDir, 'snapshots', name);
  await writeFile(path, `[Container]\n${image === null ? '' : `Image=${image}\n`}Network=host\n`);
  const t = new Date(Date.now() - ageS * 1000);
  await utimes(path, t, t);
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'updater-snapshots-'));
  await mkdir(join(dataDir, 'snapshots'));
  vi.stubEnv('DOCTOR_DATA', dataDir);
  vi.resetModules();
  ({ newestSnapshotImageRef } = await import('../src/quadlet/rewriter.js'));
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

describe('newestSnapshotImageRef', () => {
  it('is null without a snapshot of the Quadlet', async () => {
    expect(await newestSnapshotImageRef(QUADLET)).toBeNull();
  });

  it('reads the Image= ref of the newest snapshot of that Quadlet only', async () => {
    await snapshot(`a-${QUADLET}`, 'ghcr.io/dirkwa/signalk-updater-server:1.2.0', 300);
    await snapshot(`b-${QUADLET}`, 'ghcr.io/dirkwa/signalk-updater-server:latest', 100);
    await snapshot('c-signalk-server.container', 'ghcr.io/dirkwa/signalk-server:dirkwa', 10);

    expect(await newestSnapshotImageRef(QUADLET)).toBe(
      'ghcr.io/dirkwa/signalk-updater-server:latest',
    );
  });

  it('throws when the newest snapshot cannot be read, rather than reporting none', async () => {
    const name = `e-${QUADLET}`;
    await snapshot(name, 'ghcr.io/dirkwa/signalk-updater-server:latest', 0);
    await chmod(join(dataDir, 'snapshots', name), 0);
    try {
      await expect(newestSnapshotImageRef(QUADLET)).rejects.toThrow();
    } finally {
      await rm(join(dataDir, 'snapshots', name), { force: true });
    }
  });

  it('reads an Image line written with spaces around =', async () => {
    const path = join(dataDir, 'snapshots', `f-${QUADLET}`);
    await writeFile(path, '[Container]\n  Image = ghcr.io/dirkwa/signalk-updater-server:1.2.1\n');
    try {
      expect(await newestSnapshotImageRef(QUADLET)).toBe(
        'ghcr.io/dirkwa/signalk-updater-server:1.2.1',
      );
    } finally {
      await rm(path, { force: true });
    }
  });

  it('is null when the newest snapshot has no Image= line', async () => {
    await snapshot(`d-${QUADLET}`, null, 1);
    expect(await newestSnapshotImageRef(QUADLET)).toBeNull();
  });
});
