import { CacheBackend, CacheLocation } from './cache-backend';
import { LocalCacheBackend, LocalCacheBackendOptions } from './local-cache-backend';
import { RcloneCacheBackend, RcloneCacheBackendOptions } from './rclone-cache-backend';

/**
 * Resolves one configured CacheLocation to the backend that can serve it.
 * New backends register here instead of adding another parallel cache path.
 */
export class CacheBackendRegistry {
  private readonly backends: CacheBackend[] = [];

  constructor(backends: CacheBackend[] = []) {
    for (const backend of backends) {
      this.register(backend);
    }
  }

  register(backend: CacheBackend): void {
    if (this.backends.some((existing) => existing.protocol === backend.protocol)) {
      throw new Error(`A cache backend for protocol '${backend.protocol}' is already registered`);
    }
    this.backends.push(backend);
  }

  get(location: CacheLocation): CacheBackend {
    const backend = this.backends.find((candidate) => candidate.isCapable(location));
    if (!backend) {
      throw new Error(
        `No cache backend registered for protocol '${location.protocol}' (supported: ${this.backends
          .map((candidate) => candidate.protocol)
          .join(', ')})`,
      );
    }

    return backend;
  }

  isSupported(location: CacheLocation): boolean {
    return this.backends.some((candidate) => candidate.isCapable(location));
  }

  list(): readonly CacheBackend[] {
    return this.backends;
  }
}

export interface DefaultCacheBackendOptions {
  local?: LocalCacheBackendOptions;
  rclone?: RcloneCacheBackendOptions;
}

export function createDefaultCacheBackendRegistry(
  options: DefaultCacheBackendOptions = {},
): CacheBackendRegistry {
  return new CacheBackendRegistry([
    new LocalCacheBackend(options.local),
    new RcloneCacheBackend(options.rclone),
  ]);
}
