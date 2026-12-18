import { afterEach, describe, expect, it } from 'bun:test';
import { PluginRegistry } from './plugin-registry.ts';
import type { GameCIPlugin } from './plugin-interface.ts';

const plugin = (name: string): GameCIPlugin => ({ name, version: '1.0.0' });

describe('PluginRegistry deferred plugins', () => {
  afterEach(() => {
    PluginRegistry.reset();
  });

  it('does not register a deferred plugin until a matching command needs it', async () => {
    let loads = 0;
    PluginRegistry.registerLazy({
      name: 'lazy',
      load: async () => {
        loads++;
        return plugin('lazy');
      },
      commands: ['orchestrate', 'remote-cli-*'],
      options: ['*'],
    });

    await PluginRegistry.ensureForCommand('build');
    expect(loads).toBe(0);
    expect(PluginRegistry.hasPlugin('lazy')).toBe(false);

    await PluginRegistry.ensureForCommand('remote-cli-pre-build');
    expect(loads).toBe(1);
    expect(PluginRegistry.hasPlugin('lazy')).toBe(true);
    expect(PluginRegistry.isDeferred('lazy')).toBe(false);
  });

  it('loads a deferred plugin when options are configured for its engine', async () => {
    PluginRegistry.registerLazy({
      name: 'lazy-options',
      load: async () => ({
        ...plugin('lazy-options'),
        options: [{ engine: '*', configure: () => {} }],
      }),
      options: ['*'],
    });

    await PluginRegistry.configureOptions('*', {
      option: () => undefined,
    } as any);

    expect(PluginRegistry.hasPlugin('lazy-options')).toBe(true);
    expect(PluginRegistry.isDeferred('lazy-options')).toBe(false);
  });

  it('deduplicates concurrent loads and registers once', async () => {
    let loads = 0;
    PluginRegistry.registerLazy({
      name: 'lazy-once',
      load: async () => {
        loads++;
        await Promise.resolve();
        return plugin('lazy-once');
      },
      commands: ['orchestrate'],
    });

    await Promise.all([
      PluginRegistry.ensureForCommand('orchestrate'),
      PluginRegistry.ensureForCommand('orchestrate'),
      PluginRegistry.ensurePlugin('lazy-once'),
    ]);

    expect(loads).toBe(1);
    expect(PluginRegistry.getRegisteredPlugins().filter((p) => p.name === 'lazy-once')).toHaveLength(1);
  });

  it('keeps the deferred descriptor after a failed load so a later attempt can retry', async () => {
    let loads = 0;
    PluginRegistry.registerLazy({
      name: 'flaky',
      load: async () => {
        loads++;
        if (loads === 1) throw new Error('boom');
        return plugin('flaky');
      },
      commands: ['orchestrate'],
    });

    await expect(PluginRegistry.ensureForCommand('orchestrate')).rejects.toThrow('boom');
    expect(PluginRegistry.isDeferred('flaky')).toBe(true);

    await PluginRegistry.ensureForCommand('orchestrate');
    expect(loads).toBe(2);
    expect(PluginRegistry.hasPlugin('flaky')).toBe(true);
  });
});
