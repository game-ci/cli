import { it, expect, vi, afterEach } from 'vitest';
import { createPlugin } from './plugin-lifecycle';
import { LibraryGenerations } from './model/orchestrator/services/cache/library-generations';
import { LocalCacheService } from './model/orchestrator/services/cache/local-cache-service';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('validates generation inputs after overlays and never saves to legacy Library on initialization failure', async () => {
  vi.stubEnv('INPUT_LOCALCACHEENABLED', 'true');
  vi.stubEnv('INPUT_LIBRARYCACHEPOLICY', 'policy');
  vi.stubEnv('INPUT_SYNCSTRATEGY', 'direct-input');
  vi.stubEnv('INPUT_SYNCREVERTAFTER', 'false');
  const plugin = createPlugin();
  const order: string[] = [];
  vi.spyOn(plugin as any, 'applySyncStrategy').mockImplementation(async () => {
    order.push('sync');
  });
  vi.spyOn(LocalCacheService, 'sweepStaleLocks').mockImplementation(() => undefined as any);
  const restore = vi.spyOn(LocalCacheService, 'restoreEngineCache').mockResolvedValue(true);
  const save = vi.spyOn(LocalCacheService, 'saveEngineCache').mockResolvedValue(undefined);
  vi.spyOn(LibraryGenerations, 'begin').mockImplementation(() => {
    order.push('verify');
    throw new Error('unhydrated');
  });
  await plugin.initialize(
    { projectPath: '.', editorVersion: '6000.7.0f1', targetPlatform: 'Android' },
    process.cwd(),
  );
  await expect(plugin.beforeLocalBuild(process.cwd())).rejects.toThrow('unhydrated');
  await plugin.afterLocalBuild(process.cwd(), -1);
  expect(order).toEqual(['sync', 'verify']);
  expect(restore).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
