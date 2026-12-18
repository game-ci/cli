import path from 'node:path';
import { CacheBackend, CacheLocation, CacheRestoreResult } from './cache-backend';
import {
  LocalCacheMode,
  LocalCacheService,
  LocalCacheRestoreOptions,
  LocalCacheSaveOptions,
} from './local-cache-service';

export interface LocalCacheBackendOptions {
  /** How to store a published folder. Defaults to move-directory, as LocalCacheService does. */
  saveMode?: LocalCacheMode;
  /** How to materialize a folder. Defaults to move-directory, as LocalCacheService does. */
  restoreMode?: LocalCacheMode;
  fallbackKeys?: string[];
  validateRestored?: boolean;
  maxCacheEntries?: number;
  backgroundSave?: boolean;
}

/**
 * CacheBackend for the local filesystem. Delegates to LocalCacheService so
 * cache keys, `<root>/<key>/<folder>` layout, tar/move/copy modes and the
 * restore-side path repair behave exactly as the existing local cache does.
 * Link/copy choices remain internal to this backend.
 */
export class LocalCacheBackend implements CacheBackend {
  readonly protocol = 'local';

  constructor(private readonly options: LocalCacheBackendOptions = {}) {}

  isCapable(location: CacheLocation): boolean {
    return location.protocol === 'local';
  }

  resolveRoot(location: CacheLocation): string {
    this.assertCapable(location);

    return path.resolve(location.path);
  }

  async publish(
    location: CacheLocation,
    source: string,
    key: string,
    folder: string,
  ): Promise<void> {
    const saveOptions: LocalCacheSaveOptions = {
      saveMode: this.options.saveMode ?? 'move-directory',
      maxCacheEntries: this.options.maxCacheEntries,
      backgroundSave: this.options.backgroundSave,
    };
    await LocalCacheService.publishCacheFolder(
      source,
      this.resolveRoot(location),
      key,
      folder,
      saveOptions,
    );
  }

  async restore(
    location: CacheLocation,
    key: string,
    folder: string,
    destination: string,
  ): Promise<CacheRestoreResult> {
    const restoreOptions: LocalCacheRestoreOptions = {
      restoreMode: this.options.restoreMode ?? 'move-directory',
      fallbackKeys: this.options.fallbackKeys,
      validateRestored: this.options.validateRestored,
    };

    return LocalCacheService.restoreCacheFolderResult(
      destination,
      this.resolveRoot(location),
      key,
      folder,
      restoreOptions,
    );
  }

  private assertCapable(location: CacheLocation): void {
    if (!this.isCapable(location)) {
      throw new Error(
        `LocalCacheBackend cannot handle cache location protocol '${location.protocol}'`,
      );
    }
  }
}
