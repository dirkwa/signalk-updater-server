import type { FastifyBaseLogger } from 'fastify';
import { resolveRuntime, safe } from './podman/client.js';
import { isSemverTag, compareSemver } from './tagClassifier.js';
import { repoMatches, tagInRepo } from './signalk-image.js';

/**
 * Tagged-image retention for the three engine images.
 *
 * Every version switch / self-update pulls a new `:<semver>` and repoints
 * the rolling tag (`:latest` / `:dirkwa`), but the PRIOR semver tag is never
 * removed — so old versions accumulate on disk forever (~290 MB each for the
 * peer engines, ~1.3 GB for signalk-server). Nothing else reclaims them: the
 * installer's prunes are dangling-only (`<none>` layers), and an old semver
 * tag is a real RepoTag, not dangling.
 *
 * `podman image prune` cannot express "tagged-but-not-in-my-keep-list" — it is
 * dangling-only or all-unused (`-a`, which would also delete a version the
 * operator kept for rollback). So we remove a COMPUTED keep-list by tag.
 *
 * Safety is built on protecting image IDs, not tag strings:
 *   - the running container's image is protected by ID,
 *   - explicit `protectTags` (a switch's rollback target) by the ID they resolve to,
 *   - a rolling tag (`:latest`, `:dirkwa`, a channel head) only while it is the
 *     tag the running container was started from. Once the container runs
 *     another tag, a rolling tag left behind is just an old pull, and keeping
 *     it would pin a superseded image for good. If the running container
 *     cannot be inspected, every rolling tag stays protected, since one of
 *     them may be what it runs,
 *   - the `keep` most-recent OTHER semver tags are kept for rollback.
 * A candidate tag that shares an ID with any protected entry (the common
 * `:0.6.27` == `:latest` case) is therefore never a removal candidate, so
 * untagging it can never strand another tag's layers.
 *
 * Best-effort throughout: a failed `rmi`, a missing runtime, or a locked layer
 * degrades to a no-op. This must NEVER fail the switch/self-update that calls it.
 */

/** dockerode listImages() row — only the fields we read. */
interface ImageInfo {
  Id: string;
  RepoTags?: string[] | null;
  Created: number;
}

/** dockerode container inspect() — only the fields we read. */
interface ContainerInspect {
  Image?: string;
  /** `Image` is the ref the container was created from, e.g.
   *  `ghcr.io/o/n:latest`; podman's compat API sets no `ImageName`. */
  Config?: { Image?: string };
}

export interface RetentionOptions {
  /** How many OTHER semver tags to retain for rollback, newest-first. Default 1. */
  keep?: number;
  /** Tags never to remove, such as a switch's rollback target (the ID they
   *  resolve to is protected). */
  protectTags?: string[];
  /** Image ids never to remove: the image a switch replaced, which its pull
   *  may have moved the old tag away from. */
  protectIds?: string[];
  /** Keep every rolling tag, as when the start ref is unknown. Set by a
   *  switch that could not read the id of the image it replaced: a rolling
   *  tag may then be the only thing still naming that image. */
  keepAllRollingTags?: boolean;
  /** Channel heads such as `:master` or `:beta`, kept on the same terms as
   *  `:latest` and `:dirkwa`: only while the running container uses them. */
  rollingTags?: string[];
}

const DEFAULT_ROLLING_TAGS = ['latest', 'dirkwa'];

export interface RetentionResult {
  removed: string[];
  kept: string[];
  skipped: string[];
}

/** A fresh empty result. Not a shared singleton: the arrays are mutable, so a
 *  caller appending to a returned value must never contaminate a later no-op. */
function emptyResult(): RetentionResult {
  return { removed: [], kept: [], skipped: [] };
}

/** A locally-present `<repo>:<tag>` with its resolved image id and age. */
interface TaggedImage {
  repoTag: string;
  tag: string;
  id: string;
  created: number;
}

/**
 * The image id `container` runs, read before a switch: the pull that follows
 * can move the tag that image ran under. Undefined when it cannot be read.
 */
export async function runningImageId(container: string): Promise<string | undefined> {
  const rt = await resolveRuntime();
  if (!rt) return undefined;
  const inspected = await safe(() => rt.client.getContainer(container).inspect());
  return inspected.ok ? (inspected.value as unknown as ContainerInspect).Image : undefined;
}

/**
 * The id of the local image `ref` names, or undefined when the store has no
 * such image. Throws on any other failure, so a caller protecting that image
 * does not go ahead without it.
 */
export async function localImageId(ref: string): Promise<string | undefined> {
  const rt = await resolveRuntime();
  if (!rt) throw new Error('no container runtime');
  const inspected = await safe(() => rt.client.getImage(ref).inspect());
  if (inspected.ok) {
    const id = (inspected.value as { Id?: unknown }).Id;
    // An image that exists but reports no id cannot be protected by it.
    if (typeof id !== 'string' || id === '') throw new Error(`image ${ref} reported no id`);
    return id;
  }
  if (inspected.error.kind === 'not-found') return undefined;
  throw new Error(inspected.error.userMessage);
}

/**
 * Remove old tagged images under `repoPrefix`, keeping the running image, the
 * protected tags, the rolling tags in use, and the `keep` most-recent semver
 * versions.
 *
 * @param repoPrefix       the image repo, fully-qualified — e.g.
 *                         'ghcr.io/dirkwa/signalk-updater-server'. Pass the
 *                         SIGNALK_IMAGE / DOCTOR_IMAGE / SELF_IMAGE const (all
 *                         carry the ghcr.io host); `repoMatches` also accepts a
 *                         bare prefix, but the full ref is the convention.
 * @param runningContainer container whose image must never be removed, e.g. 'signalk-server'
 */
export async function pruneOldImagesFor(
  repoPrefix: string,
  runningContainer: string,
  opts: RetentionOptions = {},
  log?: FastifyBaseLogger,
): Promise<RetentionResult> {
  // Guard keep: a negative or non-integer value would skip the rollback-keep
  // loop and make every non-running/non-rolling semver eligible for deletion.
  // Fall back to the default rather than trusting a bad caller.
  let keep = opts.keep ?? 1;
  if (!Number.isSafeInteger(keep) || keep < 0) {
    log?.warn({ keep }, 'image-retention: invalid keep, falling back to 1');
    keep = 1;
  }
  const protectTags = new Set<string>(opts.protectTags ?? []);
  const rollingTags = new Set<string>([...DEFAULT_ROLLING_TAGS, ...(opts.rollingTags ?? [])]);

  const rt = await resolveRuntime();
  if (!rt) return emptyResult();

  const listed = await safe(() => rt.client.listImages({}));
  if (!listed.ok) return emptyResult();

  // Collect this repo's locally-present tagged images (drop <none>).
  const tagged: TaggedImage[] = [];
  for (const img of listed.value as ImageInfo[]) {
    if (!img.RepoTags) continue;
    for (const repoTag of img.RepoTags) {
      const colon = repoTag.lastIndexOf(':');
      if (colon === -1) continue;
      const repo = repoTag.slice(0, colon);
      const tag = repoTag.slice(colon + 1);
      if (tag === '<none>' || repo === '<none>') continue;
      if (!repoMatches(repo, repoPrefix)) continue;
      tagged.push({ repoTag, tag, id: img.Id, created: img.Created });
    }
  }
  if (tagged.length === 0) return emptyResult();

  // Build the protect-by-ID set. Protecting by ID (never by tag string) is what
  // makes untagging safe when several tags share one image id.
  const protectedIds = new Set<string>();

  // (a) the running container's image id. Only `.Image` (the resolved sha256
  //     id) can match TaggedImage.id. If inspect fails or the ref it was
  //     started from is absent, we degrade gracefully: every rolling tag is
  //     then protected, since one of them may be what the container runs, and
  //     the keep window still applies, so cleanup runs rather than disabling
  //     itself on a transient inspect glitch.
  let startRefKnown = false;
  let runningTag: string | undefined;
  const inspected = await safe(() => rt.client.getContainer(runningContainer).inspect());
  if (inspected.ok) {
    // NOTE: this id is used ONLY as a protect-set membership key — never parsed
    // for a version string (runtime-version.ts owns RuntimeIdentity). Reading
    // the id here does not reintroduce the inspect().Image version anti-pattern.
    const info = inspected.value as unknown as ContainerInspect;
    if (info.Image) protectedIds.add(info.Image);
    // The tag the container was started from is what its Quadlet starts next,
    // even after a pull moved it off the running id. Only its tag is read.
    const startRef = info.Config?.Image;
    if (startRef) {
      startRefKnown = true;
      runningTag = tagInRepo(startRef, repoPrefix);
    }
  }

  // (b) the ids of explicitly protected tags and ids, and of rolling tags in use.
  for (const id of opts.protectIds ?? []) protectedIds.add(id);
  for (const t of tagged) {
    const rollingInUse =
      rollingTags.has(t.tag) &&
      (opts.keepAllRollingTags === true || !startRefKnown || t.tag === runningTag);
    if (protectTags.has(t.tag) || rollingInUse) protectedIds.add(t.id);
  }

  // (c) the `keep` most-recent semver versions for rollback, newest-first —
  // but counted among versions NOT already protected above. The running/rolling
  // image is usually itself a semver (e.g. :0.6.27 == :latest); letting it
  // consume the keep budget would push the genuinely-previous version (:0.6.25)
  // out of the window and delete the one tag rollback needs. Skip ids already
  // protected so `keep` measures rollback depth, not total semver count.
  const semverNewestFirst = tagged
    .filter((t) => isSemverTag(t.tag))
    .sort((a, b) => compareSemver(b.tag, a.tag));
  let kept = 0;
  for (const t of semverNewestFirst) {
    if (kept >= keep) break;
    if (protectedIds.has(t.id)) continue;
    protectedIds.add(t.id);
    kept++;
  }

  // Remove every tag whose id is not protected. force:false so a still-referenced
  // layer refuses rather than cascading; safe() so any error is a no-op skip.
  const result: RetentionResult = { removed: [], kept: [], skipped: [] };
  for (const t of tagged) {
    if (protectedIds.has(t.id)) {
      result.kept.push(t.repoTag);
      continue;
    }
    const removed = await safe(() => rt.client.getImage(t.repoTag).remove({ force: false }));
    if (removed.ok) result.removed.push(t.repoTag);
    else result.skipped.push(t.repoTag);
  }

  if (result.removed.length > 0) {
    log?.info(
      { removed: result.removed, kept: result.kept, skipped: result.skipped },
      `image-retention: reclaimed ${result.removed.length} old image(s) for ${repoPrefix}`,
    );
  }
  return result;
}
