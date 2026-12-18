import { describe, expect, it } from 'vitest';
import { CacheBackend, CacheLocation } from './cache-backend';
import { CacheBackendRegistry, createDefaultCacheBackendRegistry } from './cache-backends';

describe('CacheBackendRegistry', () => {
  it('resolves local and rclone locations to their default backends', () => {
    const registry = createDefaultCacheBackendRegistry();

    expect(registry.get({ protocol: 'local', path: '/tmp/cache' }).protocol).toBe('local');
    expect(registry.get({ protocol: 'rclone', path: 'remote:bucket/prefix' }).protocol).toBe(
      'rclone',
    );
    expect(registry.isSupported({ protocol: 'local', path: '/tmp/cache' })).toBe(true);
    expect(registry.isSupported({ protocol: 's3', path: 'bucket/prefix' })).toBe(false);
  });

  it('fails clearly when no backend supports a location', () => {
    const registry = createDefaultCacheBackendRegistry();

    expect(() => registry.get({ protocol: 's3', path: 'bucket/prefix' })).toThrow(
      /No cache backend registered for protocol 's3' \(supported: local, rclone\)/,
    );
  });

  it('allows adding a backend for a new protocol', () => {
    const custom: CacheBackend = {
      protocol: 's3',
      isCapable: (location: CacheLocation) => location.protocol === 's3',
      resolveRoot: (location: CacheLocation) => location.path,
      publish: async () => {},
      restore: async (location, key, folder) => ({
        status: 'hit',
        key,
        folder,
        source: location.path,
      }),
    };
    const registry = createDefaultCacheBackendRegistry();
    registry.register(custom);

    expect(registry.get({ protocol: 's3', path: 'bucket/prefix' })).toBe(custom);
    expect(registry.list().map((backend) => backend.protocol)).toEqual(['local', 'rclone', 's3']);
  });

  it('rejects duplicate backend protocols', () => {
    const registry = createDefaultCacheBackendRegistry();

    expect(() => registry.register(createDefaultCacheBackendRegistry().list()[0])).toThrow(
      /already registered/,
    );
  });
});
