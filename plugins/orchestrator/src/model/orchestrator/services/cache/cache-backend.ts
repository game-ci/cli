/**
 * One interface for every place build caches can live.
 *
 * The local disk cache (Library/LFS in `local-cache-service.ts`) and the
 * remote stores (rclone/S3 built-in container hooks) grew as separate systems
 * with separate configuration knobs. Backends implement this interface so
 * selection can be driven by one `CacheLocation` descriptor and adding a
 * store means implementing one contract.
 *
 * Layout is shared by every backend: a cache entry lives at
 * `<root>/<key>/<folder>`, where `folder` is an engine cache folder such as
 * `Library` or `lfs` and `key` is the build's cache key. Local link/copy
 * choices stay an implementation detail of the local backend.
 */

export type CacheLocationProtocol = 'local' | 'rclone' | 's3' | (string & {});

export interface CacheLocation {
  protocol: CacheLocationProtocol;
  /**
   * Local filesystem directory for `local`, or the backend's root (for
   * example an rclone remote path such as `remote:bucket/prefix`).
   */
  path: string;
  /** Backend-specific settings that do not fit the common location shape. */
  options?: Record<string, string | undefined>;
}

export type CacheRestoreResult =
  | { status: 'hit'; key: string; folder: string; source?: string }
  | { status: 'miss'; key: string; folder: string; reason?: string }
  | { status: 'failed'; key: string; folder: string; error: Error };

/**
 * A storage backend for cache entries. `source` and `destination` are
 * workspace roots: folder `<source>/<folder>` is published and
 * `<destination>/<folder>` is materialized, matching LocalCacheService's
 * existing cache layout and call sites.
 */
export interface CacheBackend {
  readonly protocol: CacheLocationProtocol;
  isCapable(location: CacheLocation): boolean;
  resolveRoot(location: CacheLocation): string;
  publish(location: CacheLocation, source: string, key: string, folder: string): Promise<void>;
  restore(
    location: CacheLocation,
    key: string,
    folder: string,
    destination: string,
  ): Promise<CacheRestoreResult>;
}

export function toCacheError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
