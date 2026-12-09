import { resolveRuntime, safe } from './podman/client.js';
import { rewriteQuadletImage, writeLastGood } from './quadlet/rewriter.js';
import {
  daemonReload,
  isSafeToStop,
  startUnit,
  stopUnitAndWait,
  waitWhileActivating,
} from './dbus/systemd-user.js';
import { withMutex, MutexBusyError } from './mutex.js';
import { preSwitchBackup, type BackupResult } from './backup.js';
import {
  DEFAULT_HEALTH_TIMEOUT_MS,
  POST_SETTLE_HEALTH_TIMEOUT_MS,
  pollHealth,
  pullImage,
  trialRun,
} from './container-ops.js';
import { publishSwitchEvent } from './switch-progress-broker.js';
import { refreshDoctorDrift } from './drift-client.js';
import { invalidate as invalidateUpdatesCache } from './update-checker.js';
import { pruneOldImagesFor, runningImageId } from './image-retention.js';
import { resolveSignalkHealthUrl } from './signalk-url-resolver.js';
import { recordOutcome } from './last-outcome.js';
import type { SwitchResult } from './types.js';
import { ghcrPath, repoOfRef, resolveSignalkImage, tagInRepo } from './signalk-image.js';
import { recordImageSource, recordImageSourceForRef } from './image-source.js';

const SIGNALK_QUADLET = 'signalk-server.container';
const SIGNALK_UNIT = 'signalk-server.service';
const TRIAL_NAME_PREFIX = 'signalk-updater-trial';

export interface SwitchInput {
  tag: string;
  skipBackup?: boolean;
  healthTimeoutMs?: number;
  /** Full image ref to switch to, overriding `<resolved repo>:<tag>`.
   *  Internal use only (the rollback route passes the last-good entry's
   *  recorded ref so a rollback stays on the repo it was recorded from
   *  even after the operator changed the repo in the Advanced tab). The
   *  public switch route never forwards this from the client body. */
  image?: string;
  /** Don't pull: the image is already in the local store (loaded from an
   *  archive). The pull step becomes a local presence check, so a boat
   *  with no internet can still switch. Internal only, like `image`. */
  skipPull?: boolean;
  /** Provenance to record for the update-checker's source-aware signal.
   *  Registry switches omit it (recorded as 'registry'). */
  source?: { kind: 'archive'; name: string; mtimeMs: number };
}

/**
 * Restore the Quadlet to `previousImage`, reporting whether it actually
 * happened. The boolean is the whole point: the old code swallowed a failed
 * rewrite with `.catch(() => undefined)` and then returned `rolledBack: true`
 * regardless, so a rollback that silently did nothing -- a full or failing SD
 * card is the realistic cause, and a switch is exactly when the card is under
 * pressure -- reported success. The operator would be told the box was back on
 * the old image while it was still on the broken one.
 *
 * The raw error is logged, never surfaced: it can carry host paths, and this
 * string reaches the SSE stream and a SignalK notification.
 */
async function restoreQuadlet(previousImage: string): Promise<boolean> {
  try {
    await rewriteQuadletImage(SIGNALK_QUADLET, previousImage);
    return true;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    console.error(`switch: rollback to ${previousImage} failed: ${raw}`);
    return false;
  }
}

async function pullRemote(newImage: string, tag: string): Promise<{ ok: boolean; error?: string }> {
  publishSwitchEvent({ stage: 'pulling', to: tag, message: `Pulling ${newImage}…` });
  return pullImage(newImage);
}

/** skipPull path: the image must already be in the local store. */
async function confirmLocalImage(
  newImage: string,
  tag: string,
): Promise<{ ok: boolean; error?: string }> {
  publishSwitchEvent({ stage: 'pulling', to: tag, message: `Using local image ${newImage}…` });
  const rt = await resolveRuntime();
  if (!rt) return { ok: false, error: 'container runtime unreachable' };
  const r = await safe(() => rt.client.getImage(newImage).inspect());
  return r.ok
    ? { ok: true }
    : {
        ok: false,
        error: `image not in local store — load the file first (${r.error.userMessage})`,
      };
}

export async function performSwitch(input: SwitchInput): Promise<SwitchResult> {
  try {
    const result = await withMutex('switch', () => doSwitch(input));
    recordOutcome({
      operation: 'switch',
      ok: result.ok,
      from: result.from || undefined,
      to: result.to,
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
    return result;
  } catch (err) {
    // A thrown failure (doSwitch rejected unexpectedly) must still land in the
    // outcome cache — but mutex CONTENTION is not a completed operation, so let
    // MutexBusyError propagate un-recorded to the caller's 409 path.
    if (err instanceof MutexBusyError) throw err;
    // Store a STABLE, safe message (raw exception text can carry host paths /
    // low-level detail, and this string is surfaced via updater-status → a
    // SignalK notification). The raw error still propagates via `throw` to the
    // route handler, which logs it. Repo rule: userMessage, never raw text.
    recordOutcome({
      operation: 'switch',
      ok: false,
      to: input.tag,
      error: `switch to ${input.tag} failed`,
    });
    throw err;
  }
}

async function doSwitch(input: SwitchInput): Promise<SwitchResult> {
  const start = Date.now();
  // Resolve the repo ONCE, inside the mutex, and use the same value for the
  // pull, the Quadlet rewrite and the prune below — a settings PUT landing
  // mid-switch must not move the target between those steps.
  const newImage = input.image ?? `${(await resolveSignalkImage()).image}:${input.tag}`;
  const signalkImage = repoOfRef(newImage);
  const hooksRun: string[] = [];
  let previousImage: string;
  let snapshotPath: string;

  // 1. Pre-switch backup (best-effort)
  const backupResult: BackupResult = await preSwitchBackup(Boolean(input.skipBackup));
  if (backupResult.taken) {
    hooksRun.push(`backup:${backupResult.via}`);
  } else if (backupResult.reason === 'skipped') {
    hooksRun.push('backup:skipped');
  } else if (backupResult.reason === 'no-backup-installed') {
    hooksRun.push('backup:not-available');
  } else {
    hooksRun.push('backup:failed');
  }

  // The image running now is the rollback target the prune below keeps; read
  // its id before the pull, which may move the tag it runs under.
  const replacedImageId = await runningImageId('signalk-server');

  // 2. Pull — or, for an archive-loaded image, just confirm it's in the
  //    local store. No registry round-trip: that's the whole point of
  //    local image files on an offline boat.
  const pull = input.skipPull
    ? await confirmLocalImage(newImage, input.tag)
    : await pullRemote(newImage, input.tag);
  if (!pull.ok) {
    publishSwitchEvent({
      stage: 'failed',
      to: input.tag,
      error: `pull failed: ${pull.error}`,
    });
    return {
      ok: false,
      from: '',
      to: input.tag,
      durationMs: Date.now() - start,
      hooksRun,
      error: `pull failed: ${pull.error}`,
    };
  }

  // 3. Trial run with the new image
  publishSwitchEvent({ stage: 'trial', to: input.tag, message: 'Trial-running new image…' });
  const trial = await trialRun(newImage, TRIAL_NAME_PREFIX);
  if (!trial.ok) {
    publishSwitchEvent({
      stage: 'failed',
      to: input.tag,
      error: `trial-run failed: ${trial.error}`,
    });
    return {
      ok: false,
      from: '',
      to: input.tag,
      durationMs: Date.now() - start,
      hooksRun,
      error: `trial-run failed: ${trial.error}`,
    };
  }

  // 4. Rewrite Quadlet atomically (snapshots first)
  publishSwitchEvent({
    stage: 'rewriting-quadlet',
    to: input.tag,
    message: 'Rewriting Quadlet…',
  });
  try {
    const rewrite = await rewriteQuadletImage(SIGNALK_QUADLET, newImage);
    previousImage = rewrite.previousImage;
    snapshotPath = rewrite.snapshotPath;
  } catch (err) {
    // Don't embed the raw exception (can carry host paths) in the surfaced
    // error — it flows to the SSE event and, via recordOutcome, to a SignalK
    // notification. Log the raw detail; surface a stable message.
    const raw = err instanceof Error ? err.message : String(err);
    console.error(`switch: quadlet rewrite failed for ${input.tag}: ${raw}`);
    publishSwitchEvent({
      stage: 'failed',
      to: input.tag,
      error: 'quadlet rewrite failed',
    });
    return {
      ok: false,
      from: '',
      to: input.tag,
      durationMs: Date.now() - start,
      hooksRun,
      error: 'quadlet rewrite failed',
    };
  }

  // 5. daemon-reload + restart
  publishSwitchEvent({
    stage: 'daemon-reload',
    to: input.tag,
    from: previousImage,
    message: 'Reloading systemd and restarting signalk-server…',
  });
  // Use stopUnit + startUnit instead of restartUnit. When the old
  // container exits non-zero (status=137 from SIGKILL because
  // signalk-server doesn't trap SIGTERM; or status=143 even on a clean
  // SIGTERM exit because systemd treats signal-deaths as failures), the
  // `Restart=` policy schedules an auto-restart on top of our DBus
  // restart request — adding a ~90s gap before the new container
  // actually starts. An intentional Stop suppresses the Restart= policy
  // for that transition (per systemd.service(5)), so the unit goes
  // Stop → inactive → Start with no auto-restart delay. Observed on
  // both signalk-server (Restart=always) and the doctor/updater
  // (Restart=on-failure) — the auto-restart timer fires regardless of
  // policy choice, only the trigger condition differs.
  const dbusOk = await safe(async () => {
    await daemonReload();
    publishSwitchEvent({
      stage: 'restarting',
      to: input.tag,
      from: previousImage,
      message: 'Stopping signalk-server…',
    });
    await stopUnitAndWait(SIGNALK_UNIT);
    publishSwitchEvent({
      stage: 'restarting',
      to: input.tag,
      from: previousImage,
      message: 'Starting signalk-server on new image…',
    });
    await startUnit(SIGNALK_UNIT);
  });
  if (!dbusOk.ok) {
    // Try to roll back the Quadlet before bailing
    publishSwitchEvent({
      stage: 'rolling-back',
      to: input.tag,
      from: previousImage,
      error: `systemd restart failed: ${dbusOk.error.userMessage}`,
    });
    const rolledBack = previousImage ? await restoreQuadlet(previousImage) : false;
    publishSwitchEvent({
      stage: 'failed',
      to: input.tag,
      from: previousImage,
      error: `systemd restart failed: ${dbusOk.error.userMessage}`,
    });
    return {
      ok: false,
      from: previousImage,
      to: input.tag,
      durationMs: Date.now() - start,
      hooksRun,
      error: `systemd restart failed: ${dbusOk.error.userMessage}`,
      rolledBack,
    };
  }

  // 6. Health poll
  publishSwitchEvent({
    stage: 'health-poll',
    to: input.tag,
    from: previousImage,
    message: 'Waiting for signalk-server to become healthy…',
  });
  const timeoutMs = input.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const healthUrl = await resolveSignalkHealthUrl();
  let healthy = await pollHealth(healthUrl, timeoutMs, {
    // signalk-server's SSL plugin redirects :80/signalk to a self-signed
    // https endpoint; accept it on this local liveness probe (see
    // pollHealth's PollHealthOptions doc).
    allowSelfSigned: true,
    onProgress: (p) => {
      // Re-emit on each attempt so the UI shows progress instead of going
      // silent for the (potentially) 3 minutes the wait can take. Same
      // `stage: health-poll`; only the message changes.
      publishSwitchEvent({
        stage: 'health-poll',
        to: input.tag,
        from: previousImage,
        message: `Polling /signalk… ${Math.round(p.elapsedMs / 1000)}s of ${Math.round(p.timeoutMs / 1000)}s (attempt ${p.attempt})`,
      });
    },
  });
  // An expired health poll does NOT prove the switch failed: `startUnit` only
  // enqueues a job, and the server Quadlet budgets TimeoutStartSec=300 for a
  // slow SD-card container create against our 180s poll. The unit can still be
  // `activating` right now. Rolling back in that window is what turns a failed
  // switch into a wedged host — systemd SIGTERMs `podman run` mid-create, then
  // SIGKILLs it, and the orphaned incomplete overlay layer blocks the global
  // c/storage lock until someone SSHes in. Let the start settle, then give
  // health one more (much shorter) window before giving up.
  // Bail WITHOUT touching the unit or the Quadlet. Hands off is the only
  // coherent answer when the unit is not provably settled: if we are not
  // confident enough to stop the start, we are not confident enough to call the
  // image bad and revert the tag either. The operator gets a clear,
  // non-rolled-back failure and can decide once the unit settles.
  const handsOff = (state: string): SwitchResult => {
    const stuckError =
      `signalk-server did not reach a settled state after ${timeoutMs}ms of ` +
      `health polling (systemd reports "${state}"); left alone on ${input.tag} ` +
      `rather than risk interrupting container creation`;
    publishSwitchEvent({
      stage: 'failed',
      to: input.tag,
      from: previousImage,
      error: stuckError,
    });
    return {
      ok: false,
      from: previousImage,
      to: input.tag,
      durationMs: Date.now() - start,
      hooksRun,
      error: stuckError,
      rolledBack: false,
    };
  };

  if (!healthy) {
    const settled = await waitWhileActivating(SIGNALK_UNIT);
    if (settled === 'active') {
      publishSwitchEvent({
        stage: 'health-poll',
        to: input.tag,
        from: previousImage,
        message: 'Container finished starting after the poll window; re-checking health…',
      });
      healthy = await pollHealth(healthUrl, POST_SETTLE_HEALTH_TIMEOUT_MS, {
        allowSelfSigned: true,
      });
    } else if (!isSafeToStop(settled)) {
      // Already stuck once — do not spend a second full settle window on it.
      return handsOff(settled);
    }
  }

  if (!healthy) {
    // Re-read the state IMMEDIATELY before touching the unit. The check above
    // happened up to POST_SETTLE_HEALTH_TIMEOUT_MS ago, and that answer goes
    // stale: with Restart=always (RestartSec=10) a container that starts, fails
    // its health probe and dies is back in `activating` — a fresh `podman run`
    // creating a container — within seconds. Deciding off the pre-poll state
    // would stop the unit right on top of that create, which is the wedge this
    // whole block exists to prevent. waitWhileActivating also rides out a
    // create that is merely slow, so the common case costs one DBus read.
    const current = await waitWhileActivating(SIGNALK_UNIT);
    if (!isSafeToStop(current)) return handsOff(current);
  }

  if (!healthy) {
    publishSwitchEvent({
      stage: 'rolling-back',
      to: input.tag,
      from: previousImage,
      error: `signalk-server did not become healthy within ${timeoutMs}ms`,
    });
    // Two independent facts, both required before this counts as a rollback:
    // that the unit actually stopped, and that the Quadlet actually went back.
    // Either one failing leaves the box somewhere other than "on the old image".
    let stopConfirmed = false;
    let quadletRestored = false;
    let configApplied = false;
    if (previousImage) {
      // STOP FIRST, before any other I/O. The safe-state decision above is only
      // valid for as long as nothing else awaits: rewriteQuadletImage fsyncs
      // (tmp + rename + dir-fsync) and daemonReload is a DBus round trip, and on
      // an SD card those take seconds — comfortably inside RestartSec=10. An
      // unhealthy container that exits in that gap is back in `activating` with
      // a fresh `podman run` in flight, and the stop would land on the create.
      // Stopping first shrinks the window to the call itself.
      //
      // Ordering is safe: an intentional Stop suppresses the Restart= policy for
      // that transition, so the unit stays down while the Quadlet is rewritten,
      // and the startUnit below picks up the rolled-back image either way.
      // The stop result is load-bearing, not fire-and-forget: `safe` returns
      // ok:false when the DBus StopUnit rejects, or when stopUnitAndWait gives
      // up polling for a terminal state. Either way the unit may still be
      // running the new image, so a rollback reported as complete would be a
      // lie. Recorded and surfaced below.
      const stopped = await safe(() => stopUnitAndWait(SIGNALK_UNIT));
      stopConfirmed = stopped.ok;
      if (!stopped.ok) {
        console.error(
          `switch: rollback stop of ${SIGNALK_UNIT} unconfirmed: ${stopped.error.userMessage}`,
        );
      }
      quadletRestored = await restoreQuadlet(previousImage);
      // daemon-reload's result matters as much as the rewrite's: without it
      // systemd keeps the unit it generated from the NEW image's Quadlet, so
      // the start below brings the container back up on exactly the image we
      // are rolling away from, while the Quadlet on disk says otherwise.
      // Restoring the file and applying it are two different claims.
      //
      // Separate safe() calls, NOT one block: we have already stopped the unit,
      // and an intentional Stop suppresses Restart=, so anything that skips the
      // start leaves it deliberately down. Sharing a try with daemonReload would
      // make a reload failure turn a rollback into an outage. Always attempt the
      // start, even against a stale unit definition.
      const reloaded = await safe(() => daemonReload());
      configApplied = reloaded.ok;
      if (!reloaded.ok) {
        console.error(`switch: rollback daemon-reload failed: ${reloaded.error.userMessage}`);
      }
      await safe(() => startUnit(SIGNALK_UNIT));
    }
    // Say which half failed. "did not become healthy" alone would let an
    // operator assume the box is back on the old image when it may not be.
    let rollbackError = `signalk-server did not become healthy within ${timeoutMs}ms`;
    if (previousImage && !stopConfirmed) {
      rollbackError +=
        ', and the rollback could not confirm the unit stopped -- it may still be ' +
        'running the new image';
    } else if (previousImage && !quadletRestored) {
      rollbackError += ', and the Quadlet could not be restored to the previous image';
    } else if (previousImage && !configApplied) {
      rollbackError +=
        ', and the restored Quadlet could not be applied (daemon-reload failed), so the ' +
        'unit may have restarted on the new image';
    } else if (!previousImage) {
      rollbackError += '; no previous image was recorded, so nothing was rolled back';
    }
    publishSwitchEvent({
      stage: 'failed',
      to: input.tag,
      from: previousImage,
      error: rollbackError,
    });
    return {
      ok: false,
      from: previousImage,
      to: input.tag,
      durationMs: Date.now() - start,
      hooksRun,
      error: rollbackError,
      rolledBack: stopConfirmed && quadletRestored && configApplied,
    };
  }

  // 7. Mark last-good
  await writeLastGood(SIGNALK_QUADLET, {
    tag: input.tag,
    image: newImage,
    snapshotPath,
  }).catch(() => undefined);

  // 7b. Record provenance for the source-aware update signal (best-effort;
  //     see src/image-source.ts). Archive switches remember the file so
  //     "update available" can mean "a newer file appeared".
  await (
    input.source
      ? recordImageSource(SIGNALK_QUADLET, {
          ref: newImage,
          source: 'archive',
          archive: input.source.name,
          archiveMtimeMs: input.source.mtimeMs,
        })
      : input.image
        ? // Ref supplied by an internal caller (rollback): its origin is
          // whatever we remembered for that ref — an archive-sourced ref
          // stays archive-sourced.
          recordImageSourceForRef(SIGNALK_QUADLET, newImage)
        : recordImageSource(SIGNALK_QUADLET, { ref: newImage, source: 'registry' })
  ).catch(() => undefined);

  // 8. Kick the doctor's drift scan. The new image has its own pinned
  //    npm dep set, so the existing drift report is now misleading until
  //    the doctor's next jittered tick (up to 24h away). Fire-and-forget
  //    on a promise that swallows its own errors — never block the
  //    switch's completion path on a doctor-side hiccup.
  void refreshDoctorDrift();

  // 8b. Bust the update-checker cache: its imageState was computed against
  //     the image this switch just replaced, so until the next daily check
  //     /api/updates/available would keep reporting 'pull-available' for a
  //     container that now runs the newest image. Fire-and-forget; the
  //     refresh happens in the background.
  invalidateUpdatesCache();

  // 9. Reclaim superseded signalk-server images. The just-switched image, the
  //    rolling tags in use, and the immediately-previous semver are protected;
  //    older versions are removed. Awaited (not fire-and-forget) so the rmi runs
  //    INSIDE the withMutex('switch') lock wrapping this flow (CC-5) — a bare
  //    void could let removal continue after the lock released. `.catch` keeps
  //    it best-effort: a GC hiccup must never fail an otherwise-good switch.
  // Protect the tag we just switched AWAY from explicitly: on a downgrade or a
  // skipped-version switch the just-replaced image is the real rollback target,
  // which is not necessarily the newest semver that the keep window would keep.
  // On a cross-repo switch (operator changed the repo in the Advanced tab)
  // the previous ref is in another repo → previousTag is undefined.
  const previousTag = tagInRepo(previousImage, signalkImage);
  await pruneOldImagesFor(signalkImage, 'signalk-server', {
    // master + beta are channel heads (tagClassifier), not old semver images;
    // latest + dirkwa are rolling by default.
    rollingTags: ['master', 'beta'],
    protectTags: previousTag ? [previousTag] : [],
    protectIds: replacedImageId ? [replacedImageId] : [],
    keepAllRollingTags: replacedImageId === undefined,
  }).catch(() => undefined);

  // 9b. After a cross-repo switch, later prunes only look at the new repo, so
  //     the old repo's images would stay for good. They get the same
  //     retention as the new repo, with the image switched away from as the
  //     rollback target. Left alone: a switch to a local image file, whose
  //     operator may rely on images already in the store while offline, and
  //     a digest-pinned previous ref, whose image no tag identifies.
  const previousRepo = repoOfRef(previousImage);
  if (
    previousImage &&
    !input.skipPull &&
    !previousImage.includes('@') &&
    ghcrPath(previousRepo) !== ghcrPath(signalkImage)
  ) {
    const previousRepoTag = tagInRepo(previousImage, previousRepo);
    await pruneOldImagesFor(previousRepo, 'signalk-server', {
      rollingTags: ['master', 'beta'],
      protectTags: previousRepoTag ? [previousRepoTag] : [],
      protectIds: replacedImageId ? [replacedImageId] : [],
      keepAllRollingTags: replacedImageId === undefined,
    }).catch(() => undefined);
  }

  publishSwitchEvent({
    stage: 'complete',
    to: input.tag,
    from: previousImage,
    message: `Switched to ${input.tag}`,
  });

  return {
    ok: true,
    from: previousImage,
    to: input.tag,
    durationMs: Date.now() - start,
    hooksRun,
  };
}
