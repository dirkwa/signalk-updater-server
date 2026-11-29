import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Form,
  Input,
  Label,
  Progress,
  Spinner,
  Table,
} from 'reactstrap';
import { api, getApiBase } from '../api';
import { useApi } from '../hooks/useApi';
import { useToast } from '../toast';
import { useConfirm } from '../confirm';
import { fmtTime, relTime } from '../time';
import { mergeImageState } from '../image-state';
import { changelogLinkFor, dirkwaDetails, shortSha } from '../changelog-links';
import type {
  AnnotatedTag,
  ArchiveInfo,
  ArchivesResponse,
  AvailableUpdates,
  Channel,
  CurrentState,
  ImageState,
  SwitchProgressEvent,
  VersionSettings,
  VersionSettingsResponse,
  VersionsResponse,
} from '../types';

const CHANNEL_ORDER: Channel[] = ['stable', 'beta', 'master', 'dirkwa'];

const CHANNEL_DESCRIPTIONS: Record<Channel, string> = {
  stable: 'Production releases — long-tested, recommended for boats in use.',
  beta: 'Pre-release builds — newer features, may have rough edges.',
  master: 'Bleeding edge from the master branch — every commit on signalk-server/main.',
  // The dirkwa bucket also collects every unrecognised tag, so for a fork
  // repo (Advanced tab) this card is what the operator sees — name the
  // repo actually being listed rather than a hard-coded owner.
  dirkwa: 'Custom builds maintained in the configured image repository.',
};

function channelDescription(channel: Channel, imageRepo: string | undefined): string {
  if (channel === 'dirkwa' && imageRepo) return `Custom builds maintained in ${imageRepo}.`;
  return CHANNEL_DESCRIPTIONS[channel];
}

const STAGE_LABELS: Record<SwitchProgressEvent['stage'], string> = {
  idle: 'Idle',
  loading: 'Loading image file',
  pulling: 'Pulling image',
  trial: 'Trial run',
  'rewriting-quadlet': 'Rewriting Quadlet',
  'daemon-reload': 'Reloading systemd',
  restarting: 'Restarting',
  'health-poll': 'Waiting for healthy',
  'rolling-back': 'Rolling back',
  complete: 'Complete',
  failed: 'Failed',
};

// Coarse progress estimate per stage — gives the bar something to move
// against while the actual flow advances. The pull stage is the
// long-tail outlier (~10s of MB over LTE) so it dominates the curve.
const STAGE_PROGRESS: Record<SwitchProgressEvent['stage'], number> = {
  idle: 0,
  loading: 25,
  pulling: 25,
  trial: 50,
  'rewriting-quadlet': 60,
  'daemon-reload': 65,
  restarting: 70,
  'health-poll': 90,
  'rolling-back': 95,
  complete: 100,
  failed: 100,
};

const ACTIVE_STAGES: ReadonlySet<SwitchProgressEvent['stage']> = new Set([
  'loading',
  'pulling',
  'trial',
  'rewriting-quadlet',
  'daemon-reload',
  'restarting',
  'health-poll',
  'rolling-back',
]);

const MAX_VISIBLE_PER_CHANNEL = 25;
const LOAD_SAFETY_MS = 15 * 60 * 1000;

function shortDigest(digest: string): string {
  const hex = digest.includes(':') ? digest.slice(digest.indexOf(':') + 1) : digest;
  return hex.slice(0, 12);
}

/** The in-use row's image is stale (registry moved and/or a pulled image
 *  isn't running yet) — i.e. there's an actionable update for the tag the
 *  operator already tracks. `in-sync` / `unknown` are not drift: keep the
 *  inert "In use" rendering for those. */
function isDrift(imageState: ImageState): boolean {
  return (
    imageState === 'pull-available' ||
    imageState === 'pull-and-restart' ||
    imageState === 'restart-required'
  );
}

function isChannelVisible(channel: Channel, settings: VersionSettings | null): boolean {
  if (channel === 'stable' || channel === 'dirkwa') return true;
  if (channel === 'beta') return settings?.showBeta ?? false;
  if (channel === 'master') return settings?.showMaster ?? false;
  return true;
}

// A transient registry blip (server maps network / registry-unavailable to
// a "temporarily unavailable" / "could not reach" userMessage) reads as
// "try again", not a hard failure — common on boat LTE links. Render it
// as a calm warning with a Retry button. Anything else stays a danger
// alert. We key off the message phrasing because useApi surfaces only the
// message string, and that string now carries the retryable wording.
function isTransientRegistryError(message: string): boolean {
  return /temporarily unavailable|could not reach the registry/i.test(message);
}

function TagFetchError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const transient = isTransientRegistryError(message);
  return (
    <Alert
      color={transient ? 'warning' : 'danger'}
      className="d-flex justify-content-between align-items-center"
    >
      <span>{transient ? message : `Failed to fetch tags: ${message}`}</span>
      <Button
        size="sm"
        color={transient ? 'warning' : 'danger'}
        outline
        className="ms-3 flex-shrink-0"
        onClick={onRetry}
      >
        Retry
      </Button>
    </Alert>
  );
}

export function Versions() {
  const toast = useToast();
  const confirm = useConfirm();

  const versions = useApi<VersionsResponse>((signal) => api('/api/versions', { signal }));
  const state = useApi<CurrentState>((signal) => api('/api/state', { signal }), {
    intervalMs: 5000,
  });
  const settings = useApi<VersionSettingsResponse>((signal) =>
    api('/api/versions/settings', { signal }),
  );
  // Local image files (`~/.signalk-updater/images`). Its own endpoint, so
  // the card works when GHCR is unreachable — offline is the point.
  const archives = useApi<ArchivesResponse>((signal) => api('/api/versions/archives', { signal }));
  const [loadingName, setLoadingName] = useState<string | null>(null);
  // Image-level freshness for signalk-server's movable tag (`:dirkwa`,
  // `:master`, `:latest`). For these tags the semver never moves between
  // builds, so a digest-derived imageState is the only honest "is the
  // in-use tag actually current" signal — the in-use row uses it to offer
  // "Update & restart" instead of an inert "In use". Same source the
  // Dashboard banner reads.
  const updates = useApi<AvailableUpdates>((signal) => api('/api/updates/available', { signal }), {
    intervalMs: 5 * 60 * 1000,
  });

  const [progress, setProgress] = useState<SwitchProgressEvent | null>(null);
  const [pullingTag, setPullingTag] = useState<string | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  // Refs around versions/state so the SSE handler can refresh them
  // when a switch completes WITHOUT re-subscribing on every render.
  // We want one EventSource for the component's lifetime, not a
  // reconnect per refresh tick.
  const versionsRef = useRef(versions);
  versionsRef.current = versions;
  const stateRef = useRef(state);
  stateRef.current = state;
  const updatesRef = useRef(updates);
  updatesRef.current = updates;
  // So the SSE handler can clear the in-flight Pull spinner on the
  // terminal event (a background pull streams over the same channel).
  const pullingTagRef = useRef<string | null>(null);
  const archivesRef = useRef(archives);
  archivesRef.current = archives;
  // Same for an archive load kicked off from this tab.
  const loadingNameRef = useRef<string | null>(null);
  // Bounded recovery when the SSE terminal event for a load never arrives
  // (stream dropped, tab suspended, engine restarted mid-load): armed on
  // Load, disarmed by the terminal event. Without it the card stays busy
  // until a page reload AND the stale ref would swallow the NEXT terminal
  // event (a later switch would toast "Loaded …"). Same pattern as the
  // Dashboard's doctor-update safety timer. 15 min covers a multi-GB load
  // from a slow SD card with slack.
  const loadSafetyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disarmLoadSafety = useCallback((): void => {
    if (loadSafetyTimer.current !== null) {
      clearTimeout(loadSafetyTimer.current);
      loadSafetyTimer.current = null;
    }
  }, []);
  useEffect(() => () => disarmLoadSafety(), [disarmLoadSafety]);
  // True when a switch was kicked off from THIS tab, so the SSE handler
  // toasts its terminal outcome (the 202 response no longer carries it).
  const switchInitiatedRef = useRef(false);
  const toastRef = useRef(toast);
  toastRef.current = toast;

  // Open one persistent SSE channel so the progress card reflects any
  // in-flight switch, even one another browser kicked off. The broker
  // emits its lastEvent immediately on connect, so reloading the tab
  // mid-flow picks the state right back up.
  useEffect(() => {
    const es = new EventSource(`${getApiBase()}/api/versions/switch/stream`);
    eventSourceRef.current = es;
    es.onmessage = (ev: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(ev.data) as SwitchProgressEvent;
        // The broker is shared with doctor-update progress (target:'doctor',
        // shown on the Dashboard's Doctor card). This Versions card is for
        // signalk-server only — ignore doctor events so a doctor update
        // doesn't leak a "Switch progress" card here. Absent target means
        // signalk-server (pre-discriminator / switch events).
        if (parsed.target === 'doctor') return;
        setProgress(parsed);
        if (parsed.stage === 'complete' || parsed.stage === 'failed') {
          // Refresh the version list + state so the "in use" badge and
          // isLocal flags catch up. Also refresh the updates cache so the
          // in-use row's drift action clears once the new digest is
          // running (the in-memory cache is busted server-side on a
          // successful switch, but the webapp still needs to re-read it).
          void versionsRef.current.refresh();
          void stateRef.current.refresh();
          void updatesRef.current.refresh();
          void archivesRef.current.refresh();
          // A background archive load streams over this channel too.
          if (loadingNameRef.current !== null) {
            const name = loadingNameRef.current;
            loadingNameRef.current = null;
            setLoadingName(null);
            if (loadSafetyTimer.current !== null) {
              clearTimeout(loadSafetyTimer.current);
              loadSafetyTimer.current = null;
            }
            if (parsed.stage === 'complete') {
              toastRef.current.show(parsed.message ?? `Loaded ${name}`, 'ok');
            } else {
              toastRef.current.show(`Load failed: ${parsed.error ?? 'unknown error'}`, 'err', 8000);
            }
          } else if (pullingTagRef.current !== null) {
            // A background pull streams over this same channel. If one was in
            // flight from this tab, clear its spinner and report the outcome
            // (the POST returned 202 immediately, so the result only arrives
            // here, never on the request promise).
            const tag = pullingTagRef.current;
            pullingTagRef.current = null;
            setPullingTag(null);
            if (parsed.stage === 'complete') {
              toastRef.current.show(`Pulled ${tag}`, 'ok');
            } else {
              toastRef.current.show(`Pull failed: ${parsed.error ?? 'unknown error'}`, 'err', 8000);
            }
          } else if (switchInitiatedRef.current) {
            // A switch kicked off from this tab finished. The 202 response
            // didn't carry the outcome, so report it here.
            switchInitiatedRef.current = false;
            if (parsed.stage === 'complete') {
              toastRef.current.show(`Switched to ${parsed.to ?? ''}`.trim(), 'ok');
            } else {
              toastRef.current.show(
                `Switch failed: ${parsed.error ?? 'unknown error'}`,
                'err',
                8000,
              );
            }
          }
        }
      } catch {
        // ignore malformed events; heartbeats arrive as `: heartbeat` and
        // don't trigger onmessage at all.
      }
    };
    return () => {
      es.close();
      eventSourceRef.current = null;
    };
  }, []);

  const refreshFromRegistry = useCallback(async (): Promise<void> => {
    try {
      const fresh = await api<VersionsResponse>('/api/versions/check', { method: 'POST' });
      await versions.refresh();
      toast.show(`Fetched ${countTags(fresh)} tags from GHCR`, 'ok');
    } catch (err) {
      toast.show(
        `Refresh failed: ${err instanceof Error ? err.message : String(err)}`,
        'err',
        6000,
      );
    }
  }, [toast, versions]);

  const toggleSetting = useCallback(
    async (key: 'showBeta' | 'showMaster', value: boolean): Promise<void> => {
      try {
        await api<VersionSettings>('/api/versions/settings', {
          method: 'PUT',
          body: { [key]: value },
        });
        await settings.refresh();
      } catch (err) {
        toast.show(
          `Could not save setting: ${err instanceof Error ? err.message : String(err)}`,
          'err',
          6000,
        );
      }
    },
    [settings, toast],
  );

  const doPull = useCallback(
    async (tag: string): Promise<void> => {
      setPullingTag(tag);
      pullingTagRef.current = tag;
      try {
        // Returns 202 immediately; the pull runs server-side and streams
        // progress + the terminal result over the switch-progress SSE. The
        // spinner is cleared and the outcome toasted by the SSE handler, NOT
        // here — a full image pull takes minutes and the embedded proxy
        // would 502 a blocking request. We only handle a synchronous
        // dispatch failure (bad request / engine unreachable).
        await api('/api/versions/pull', { method: 'POST', body: { tag } });
        toast.show(`Pulling ${tag}… (progress below)`, 'info');
      } catch (err) {
        pullingTagRef.current = null;
        setPullingTag(null);
        toast.show(
          `Could not start pull: ${err instanceof Error ? err.message : String(err)}`,
          'err',
          8000,
        );
      }
    },
    [toast],
  );

  const doSwitch = useCallback(
    async (tag: string): Promise<void> => {
      const r = await confirm.ask({
        title: `Switch to ${tag}?`,
        body: 'signalk-server will be stopped, the new image pulled (if not already cached), and the container restarted on the new tag. A pre-switch backup runs if signalk-backup is installed. Estimated downtime: 30–90s.',
        okLabel: 'Switch',
        showSkipBackup: true,
      });
      if (!r.confirmed) return;
      try {
        // Returns 202 immediately; the switch runs server-side and streams
        // stages over the SSE channel (rendered by the progress card). The
        // terminal outcome toast + refresh are handled by the SSE handler,
        // NOT here — a blocking request would 502 through the embedded
        // proxy mid-switch. We only handle a synchronous dispatch failure.
        switchInitiatedRef.current = true;
        toast.show(`Switching to ${tag}… (progress below)`, 'info');
        await api('/api/versions/switch', {
          method: 'POST',
          body: { tag, skipBackup: r.skipBackup },
        });
      } catch (err) {
        switchInitiatedRef.current = false;
        toast.show(
          `Could not start switch: ${err instanceof Error ? err.message : String(err)}`,
          'err',
          8000,
        );
      }
    },
    [confirm, toast],
  );

  const doLoadArchive = useCallback(
    async (name: string): Promise<void> => {
      setLoadingName(name);
      loadingNameRef.current = name;
      disarmLoadSafety();
      loadSafetyTimer.current = setTimeout(() => {
        loadSafetyTimer.current = null;
        if (loadingNameRef.current === name) {
          loadingNameRef.current = null;
          setLoadingName(null);
          toastRef.current.show(
            `No completion reported for ${name} — refresh to see whether it loaded.`,
            'err',
            8000,
          );
          void archivesRef.current.refresh();
        }
      }, LOAD_SAFETY_MS);
      try {
        // 202 + SSE, same as pre-pull: outcome arrives on the stream.
        await api('/api/versions/archives/load', { method: 'POST', body: { name } });
      } catch (err) {
        disarmLoadSafety();
        loadingNameRef.current = null;
        setLoadingName(null);
        toast.show(
          `Could not start load: ${err instanceof Error ? err.message : String(err)}`,
          'err',
          8000,
        );
      }
    },
    [disarmLoadSafety, toast],
  );

  const doSwitchArchive = useCallback(
    async (a: ArchiveInfo): Promise<void> => {
      // Name the FILE, not a ref: a multi-tag archive's actual target ref is
      // picked server-side (repo-preferred, else first) and echoed in the
      // 202 / SSE events.
      const r = await confirm.ask({
        title: `Switch to the image in ${a.name}?`,
        body: 'signalk-server will be stopped and restarted on the image loaded from this file. No registry is contacted. A pre-switch backup runs if signalk-backup is installed. Estimated downtime: 30–90s.',
        okLabel: 'Switch',
        showSkipBackup: true,
      });
      if (!r.confirmed) return;
      try {
        switchInitiatedRef.current = true;
        toast.show(`Switching to the image in ${a.name}… (progress below)`, 'info');
        await api('/api/versions/archives/switch', {
          method: 'POST',
          body: { name: a.name, skipBackup: r.skipBackup },
        });
      } catch (err) {
        switchInitiatedRef.current = false;
        toast.show(
          `Could not start switch: ${err instanceof Error ? err.message : String(err)}`,
          'err',
          8000,
        );
      }
    },
    [confirm, toast],
  );

  const doDeleteArchive = useCallback(
    async (name: string): Promise<void> => {
      const r = await confirm.ask({
        title: `Delete ${name}?`,
        body: 'Removes the file from the image folder. An image already loaded from it stays in the local store.',
        okLabel: 'Delete',
      });
      if (!r.confirmed) return;
      try {
        await api(`/api/versions/archives/${encodeURIComponent(name)}`, { method: 'DELETE' });
        toast.show(`Deleted ${name}`, 'ok');
        await archives.refresh();
      } catch (err) {
        toast.show(
          `Could not delete: ${err instanceof Error ? err.message : String(err)}`,
          'err',
          8000,
        );
      }
    },
    [archives, confirm, toast],
  );

  // Repo the Quadlet currently points at vs. the repo we're listing (the
  // Advanced-tab setting). When they differ, a same-named tag in the new
  // repo is NOT the running image — suppress the "current" badge and say
  // so, instead of implying the operator is already on the new repo.
  const runningRepo = state.data?.signalkServer.imageRepo;
  const listedRepo = settings.data?.effectiveImageRepo;
  const repoMismatch =
    runningRepo !== undefined && listedRepo !== undefined && runningRepo !== listedRepo;
  const currentTag = repoMismatch ? null : (state.data?.signalkServer.tag ?? null);
  // Digest-level freshness of the in-use tag. Merges the instant,
  // network-free signal from /api/state with the GHCR-cadence signal from
  // /api/updates/available (the only one that ever reports
  // 'pull-available'). Drives the in-use row's "Update & restart" /
  // "Restart to apply" action for movable tags.
  const currentImageState: ImageState = mergeImageState(
    state.data?.signalkServer.imageState,
    updates.data?.signalkServer.imageState,
  );
  const switchInFlight = progress !== null && ACTIVE_STAGES.has(progress.stage);

  return (
    <>
      <div className="d-flex justify-content-between align-items-center mb-3">
        <div>
          <h2 className="mb-0">Versions</h2>
          {versions.data ? (
            <p className="text-muted small mb-0">
              Last fetched: {fmtTime(versions.data.cachedAt)} ({relTime(versions.data.cachedAt)})
            </p>
          ) : null}
        </div>
        <Button
          size="sm"
          color="secondary"
          outline
          disabled={versions.loading}
          onClick={() => void refreshFromRegistry()}
        >
          Refresh from GHCR
        </Button>
      </div>

      <Form className="mb-3 d-flex flex-wrap gap-3">
        <FormCheck
          id="showBeta"
          label="Show beta builds"
          checked={settings.data?.showBeta ?? false}
          onChange={(v) => void toggleSetting('showBeta', v)}
        />
        <FormCheck
          id="showMaster"
          label="Show development builds (master)"
          checked={settings.data?.showMaster ?? false}
          onChange={(v) => void toggleSetting('showMaster', v)}
        />
      </Form>

      {repoMismatch ? (
        <Alert color="info" className="mb-3">
          signalk-server is currently running from <code>{runningRepo}</code>; the list below comes
          from <code>{listedRepo}</code> (Advanced tab). The next Switch moves signalk-server to
          that repository.
        </Alert>
      ) : null}

      {progress !== null && progress.stage !== 'idle' ? <ProgressCard event={progress} /> : null}

      {versions.error !== null ? (
        <TagFetchError message={versions.error} onRetry={() => void refreshFromRegistry()} />
      ) : null}

      {versions.loading && !versions.data ? <Spinner /> : null}

      {versions.data
        ? CHANNEL_ORDER.map((channel) => {
            if (!isChannelVisible(channel, settings.data)) return null;
            const tags = versions.data?.channels[channel] ?? [];
            if (tags.length === 0) return null;
            return (
              <ChannelCard
                key={channel}
                channel={channel}
                tags={tags}
                currentTag={currentTag}
                currentImageState={currentImageState}
                imageRepo={listedRepo}
                pullingTag={pullingTag}
                switchInFlight={switchInFlight}
                onPull={doPull}
                onSwitch={doSwitch}
              />
            );
          })
        : null}

      <LocalFilesCard
        data={archives.data}
        error={archives.error}
        loading={archives.loading}
        loadingName={loadingName}
        switchInFlight={switchInFlight}
        currentRef={
          state.data?.signalkServer.imageRepo && state.data.signalkServer.tag
            ? `${state.data.signalkServer.imageRepo}:${state.data.signalkServer.tag}`
            : null
        }
        onLoad={doLoadArchive}
        onSwitch={doSwitchArchive}
        onDelete={doDeleteArchive}
        onRefresh={() => void archives.refresh()}
      />
    </>
  );
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${Math.round(n / (1024 * 1024))} MB`;
  return `${Math.round(n / 1024)} kB`;
}

interface LocalFilesCardProps {
  data: ArchivesResponse | null;
  error: string | null;
  loading: boolean;
  loadingName: string | null;
  switchInFlight: boolean;
  /** `repo:tag` the Quadlet currently points at, for the "current" pill. */
  currentRef: string | null;
  onLoad: (name: string) => void;
  onSwitch: (a: ArchiveInfo) => void;
  onDelete: (name: string) => void;
  onRefresh: () => void;
}

/**
 * Local image files (`podman save` archives in `~/.signalk-updater/images`).
 * Independent of the GHCR listing so it renders offline. Load = `podman
 * load` through the engine; Switch = the normal switch flow minus the pull.
 */
function LocalFilesCard({
  data,
  error,
  loading,
  loadingName,
  switchInFlight,
  currentRef,
  onLoad,
  onSwitch,
  onDelete,
  onRefresh,
}: LocalFilesCardProps) {
  const busy = loadingName !== null || switchInFlight;
  return (
    <Card className="mb-3">
      <CardHeader className="d-flex justify-content-between align-items-center">
        <div>
          <strong>Local image files</strong>
          <span className="text-muted small ms-2">
            Archives from <code>podman save</code> in <code>~/.signalk-updater/images</code> — load
            and switch without internet.
          </span>
        </div>
        <Button size="sm" color="secondary" outline disabled={loading} onClick={onRefresh}>
          Refresh
        </Button>
      </CardHeader>
      <CardBody>
        {error !== null ? (
          <Alert color="warning" className={data ? 'mb-3' : 'mb-0'}>
            Could not read the image folder ({error}).
          </Alert>
        ) : null}
        {loading && !data ? <Spinner size="sm" /> : null}
        {data && data.archives.length === 0 ? (
          <div className="text-muted small">
            No image files yet. On a machine with internet run{' '}
            <code>podman save ghcr.io/dirkwa/signalk-server:&lt;tag&gt; -o signalk-server.tar</code>{' '}
            (or <code>podman save … | gzip &gt; signalk-server.tar.gz</code>) and copy the file into{' '}
            <code>~/.signalk-updater/images</code> on the boat.
          </div>
        ) : null}
        {data && data.archives.length > 0 ? (
          <Table size="sm" responsive className="mb-0 align-middle">
            <thead>
              <tr>
                <th>File</th>
                <th>Image</th>
                <th>Size</th>
                <th>Modified</th>
                <th className="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.archives.map((a) => {
                const isCurrent = currentRef !== null && (a.refs ?? []).includes(currentRef);
                const canSwitch = a.loaded && (a.refs?.length ?? 0) > 0 && !isCurrent;
                const isLoading = loadingName === a.name;
                return (
                  <tr key={a.name}>
                    <td className="font-monospace">{a.name}</td>
                    <td className="font-monospace small">
                      {a.refs === null ? (
                        <span className="text-muted">unknown until loaded</span>
                      ) : a.refs.length === 0 ? (
                        <span className="text-muted">no repository:tag in archive</span>
                      ) : (
                        a.refs.join(', ')
                      )}{' '}
                      {isCurrent ? <Badge color="primary">current</Badge> : null}
                      {!isCurrent && a.loaded ? <Badge color="success">loaded</Badge> : null}
                    </td>
                    <td>{fmtBytes(a.size)}</td>
                    <td title={a.mtime}>{relTime(a.mtime)}</td>
                    <td className="text-end text-nowrap">
                      <Button
                        size="sm"
                        color="secondary"
                        outline
                        className="me-1"
                        disabled={busy}
                        onClick={() => onLoad(a.name)}
                        title="podman load this file into the local image store"
                      >
                        {isLoading ? <Spinner size="sm" className="me-1" /> : null}
                        {a.loaded ? 'Reload' : 'Load'}
                      </Button>
                      <Button
                        size="sm"
                        color="primary"
                        className="me-1"
                        disabled={busy || !canSwitch}
                        onClick={() => onSwitch(a)}
                        title={
                          !a.loaded
                            ? 'Load the file first'
                            : (a.refs?.length ?? 0) === 0
                              ? 'Archive carries no repository:tag'
                              : undefined
                        }
                      >
                        {isCurrent ? 'In use' : 'Switch'}
                      </Button>
                      <Button
                        size="sm"
                        color="danger"
                        outline
                        disabled={busy}
                        onClick={() => onDelete(a.name)}
                      >
                        Delete
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        ) : null}
      </CardBody>
    </Card>
  );
}

interface FormCheckProps {
  id: string;
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}

function FormCheck({ id, label, checked, onChange }: FormCheckProps) {
  return (
    <div className="form-check">
      <Input
        type="checkbox"
        id={id}
        className="form-check-input"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <Label for={id} className="form-check-label">
        {label}
      </Label>
    </div>
  );
}

function ProgressCard({ event }: { event: SwitchProgressEvent }) {
  const isError = event.stage === 'failed' || event.stage === 'rolling-back';
  const color =
    event.stage === 'complete'
      ? 'success'
      : event.stage === 'failed'
        ? 'danger'
        : event.stage === 'rolling-back'
          ? 'warning'
          : 'info';
  return (
    <Card className="mb-3">
      <CardHeader className="d-flex justify-content-between align-items-center">
        <strong>Switch progress</strong>
        <Badge color={color}>{STAGE_LABELS[event.stage]}</Badge>
      </CardHeader>
      <CardBody>
        <p className="mb-2">
          {event.message ?? STAGE_LABELS[event.stage]}
          {event.to ? <span className="text-muted ms-2">→ {event.to}</span> : null}
        </p>
        <Progress
          animated={ACTIVE_STAGES.has(event.stage)}
          color={color}
          value={STAGE_PROGRESS[event.stage]}
        />
        {isError && event.error ? (
          <Alert color="danger" className="mt-2 mb-0">
            {event.error}
          </Alert>
        ) : null}
      </CardBody>
    </Card>
  );
}

function countTags(v: VersionsResponse): number {
  return CHANNEL_ORDER.reduce((n, c) => n + (v.channels[c]?.length ?? 0), 0);
}

interface ChannelCardProps {
  channel: Channel;
  tags: AnnotatedTag[];
  currentTag: string | null;
  currentImageState: ImageState;
  /** Repo being listed (for the dirkwa card's description). */
  imageRepo: string | undefined;
  pullingTag: string | null;
  switchInFlight: boolean;
  onPull: (tag: string) => void;
  onSwitch: (tag: string) => void;
}

function ChannelCard({
  channel,
  tags,
  currentTag,
  currentImageState,
  imageRepo,
  pullingTag,
  switchInFlight,
  onPull,
  onSwitch,
}: ChannelCardProps) {
  const visible = tags.slice(0, MAX_VISIBLE_PER_CHANNEL);
  const overflow = tags.length - visible.length;
  return (
    <Card className="mb-3">
      <CardHeader className="d-flex justify-content-between align-items-center">
        <div>
          <strong className="text-capitalize">{channel}</strong>
          <span className="text-muted small ms-2">{channelDescription(channel, imageRepo)}</span>
        </div>
        <Badge color="light" className="border text-dark">
          {tags.length} {tags.length === 1 ? 'tag' : 'tags'}
        </Badge>
      </CardHeader>
      <CardBody className="p-0">
        <Table size="sm" responsive className="mb-0 align-middle">
          <thead>
            <tr>
              <th>Tag</th>
              <th className="d-none d-md-table-cell">Published</th>
              <th className="d-none d-md-table-cell">Digest</th>
              <th>Cache</th>
              <th className="text-end">Action</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((t) => {
              const isCurrent = t.name === currentTag;
              const isLocal = t.isLocal === true;
              const isPulling = pullingTag === t.name;
              const changelog = changelogLinkFor(t);
              const stack = dirkwaDetails(t);
              return (
                <tr key={t.name}>
                  <td>
                    <span className="me-2">{t.name}</span>
                    {isCurrent ? <Badge color="primary">current</Badge> : null}
                    {isCurrent && isDrift(currentImageState) ? (
                      <div className="text-warning small mt-1">
                        {currentImageState === 'restart-required'
                          ? 'Newer image pulled — restart to apply'
                          : 'Newer image on registry for this tag'}
                      </div>
                    ) : null}
                    {stack ? (
                      <div className="text-muted small mt-1">
                        {stack.base ? (
                          <>
                            {'base '}
                            <a
                              href={stack.base.href}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={stack.base.label}
                            >
                              <code className="small">{shortSha(t.labels?.baseSha ?? '')}</code>
                            </a>
                          </>
                        ) : null}
                        {stack.base && stack.prs.length > 0 ? ' · ' : null}
                        {stack.prs.length > 0 ? (
                          <>
                            {'PRs'}
                            {/* A space between the links gives the list
                                break points, so a long PR stack wraps
                                instead of pushing Action off a narrow screen. */}
                            {stack.prs.map((p) => (
                              <Fragment key={p.number}>
                                {' '}
                                <a
                                  href={p.href}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={p.label}
                                >
                                  #{p.number}
                                </a>
                              </Fragment>
                            ))}
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </td>
                  <td className="d-none d-md-table-cell text-muted small">
                    {t.pushedAt ? fmtTime(t.pushedAt) : '—'}
                  </td>
                  <td className="d-none d-md-table-cell">
                    {changelog ? (
                      <a
                        href={changelog.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`${t.digest} — ${changelog.label}`}
                      >
                        <code className="small">{shortDigest(t.digest)}</code>
                      </a>
                    ) : (
                      <code className="small" title={t.digest}>
                        {shortDigest(t.digest)}
                      </code>
                    )}
                  </td>
                  <td>
                    {isLocal ? (
                      <Badge color="info">Local</Badge>
                    ) : (
                      <Badge color="secondary">Remote</Badge>
                    )}
                  </td>
                  <td className="text-end text-nowrap">
                    {isCurrent ? (
                      <CurrentRowAction
                        tag={t.name}
                        imageState={currentImageState}
                        switchInFlight={switchInFlight}
                        onSwitch={onSwitch}
                      />
                    ) : isLocal ? (
                      <Button
                        size="sm"
                        color="primary"
                        outline
                        disabled={switchInFlight}
                        onClick={() => onSwitch(t.name)}
                      >
                        Switch
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        color="secondary"
                        outline
                        disabled={isPulling || switchInFlight}
                        onClick={() => onPull(t.name)}
                      >
                        {isPulling ? (
                          <>
                            <Spinner size="sm" /> Pulling…
                          </>
                        ) : (
                          'Pull'
                        )}
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
            {overflow > 0 ? (
              <tr>
                <td colSpan={5} className="text-muted small text-center">
                  … and {overflow} older {channel} {overflow === 1 ? 'tag' : 'tags'}.
                </td>
              </tr>
            ) : null}
          </tbody>
        </Table>
      </CardBody>
    </Card>
  );
}

/** Action cell for the in-use tag row. When the in-use image is current
 *  this is the inert "In use" text. When the registry has moved the
 *  movable tag (or a pulled image hasn't been started yet) it becomes an
 *  actionable button that runs the full switch flow against the SAME tag:
 *  re-pull the moved digest → trial → rewrite Quadlet → restart →
 *  health-poll → rollback on failure. Switching to the same tag name is a
 *  Quadlet no-op but a real image upgrade — this is the only way to "pull
 *  & run the latest" for `:dirkwa` / `:master` / `:latest`, where the
 *  semver never moves between builds. */
function CurrentRowAction({
  tag,
  imageState,
  switchInFlight,
  onSwitch,
}: {
  tag: string;
  imageState: ImageState;
  switchInFlight: boolean;
  onSwitch: (tag: string) => void;
}) {
  if (!isDrift(imageState)) {
    return <span className="text-muted small">In use</span>;
  }
  // `restart-required` only needs a restart, but routing it through the
  // same switch flow (which re-pulls the already-current digest, a no-op,
  // then restarts) keeps one code path, one confirm dialog, and the same
  // rollback safety net. The label tells the operator which case it is.
  const label = imageState === 'restart-required' ? 'Restart to apply' : 'Update & restart';
  return (
    <Button size="sm" color="warning" disabled={switchInFlight} onClick={() => onSwitch(tag)}>
      {label}
    </Button>
  );
}
