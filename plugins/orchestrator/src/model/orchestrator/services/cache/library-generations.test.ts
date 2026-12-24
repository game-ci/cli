import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalCacheService } from './local-cache-service';
import { LibraryGenerations, type LibraryPolicy } from './library-generations';

describe('Library generations on disk', () => {
  let base: string, root: string, projectPath: string, library: string;
  const settings = { targetPlatform: 'Android', editorVersion: '6000.7.0f1', branch: 'main' };
  const begin = (opts: Partial<LibraryPolicy> = {}, changes = {}) =>
    LibraryGenerations.begin(JSON.stringify({ root, scope: 'sample', ...opts }), {
      projectPath,
      ...settings,
      ...changes,
    })!;
  function imported(value: string, store = 'DataStore') {
    for (const folder of [store, 'Bee', 'ShaderCache']) {
      fs.mkdirSync(path.join(library, folder), { recursive: true });
      fs.writeFileSync(path.join(library, folder, 'item'), value);
    }
    for (const file of ['SourceAssetDB', 'ArtifactDB'])
      fs.writeFileSync(path.join(library, file), value);
  }
  const item = () => fs.readFileSync(path.join(library, 'Bee', 'item'), 'utf8');
  const clear = () => fs.rmSync(library, { force: true, recursive: true });
  function entries() {
    const version = path.join(root, 'library-v1');
    const family = path.join(
      version,
      fs.readdirSync(version).find((name) => !name.startsWith('.'))!,
    );
    const slot = path.join(family, fs.readdirSync(family)[0]);
    return fs.readdirSync(slot).map((name) => path.join(slot, name));
  }

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'gameci-cache-test-'));
    root = path.join(base, 'cache');
    projectPath = path.join(base, 'project');
    library = path.join(projectPath, 'Library');
    fs.mkdirSync(projectPath);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it.each(['retained', 'rotate'])(
    'uses local snapshots with isolated checkout scopes for %s',
    (preset) => {
      vi.spyOn(os, 'homedir').mockReturnValue(base);
      vi.spyOn(fs, 'statfsSync').mockReturnValue({ bsize: 4096, bavail: 10000000 } as any);
      vi.stubEnv('GITHUB_REF', 'refs/heads/main');
      vi.stubEnv('GITHUB_EVENT_NAME', 'push');
      vi.stubEnv('GITHUB_REPOSITORY_ID', '999');
      const context = { projectPath, ...settings, profile: 'client' };
      const first = LibraryGenerations.begin(preset, context)!;
      imported('work');
      first.publish();
      expect(fs.existsSync(library)).toBe(preset === 'retained');
      clear();
      expect(LibraryGenerations.begin('off', context)).toBeUndefined();
      expect(fs.existsSync(library)).toBe(false);
      LibraryGenerations.begin(preset, { ...context, profile: 'server' });
      expect(fs.existsSync(library)).toBe(false);
      vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request');
      LibraryGenerations.begin(preset, context);
      expect(fs.existsSync(library)).toBe(false);
      vi.stubEnv('GITHUB_EVENT_NAME', 'push');
      LibraryGenerations.begin(preset, context);
      expect(item()).toBe('work');
    },
  );

  it('only exempts an explicitly managed store from legacy cleanup', async () => {
    const version = path.join(root, 'library-v1');
    fs.mkdirSync(version, { recursive: true });
    fs.utimesSync(version, 1, 1);
    await LocalCacheService.garbageCollect(root, 1);
    expect(fs.existsSync(version)).toBe(false);
    const generations = begin();
    imported('cache');
    generations.publish();
    fs.utimesSync(version, 1, 1);
    await LocalCacheService.garbageCollect(root, 1);
    expect(entries()).toHaveLength(1);
  });

  it('is inert by default and rejects unsafe policies', () => {
    expect(LibraryGenerations.begin('', {})).toBeUndefined();
    expect(LibraryGenerations.begin('off', {})).toBeUndefined();
    expect(() => LibraryGenerations.begin('typo', {})).toThrow(/retained/);
    expect(() => begin({ retain: 1 })).toThrow();
    expect(() => begin({ root: library })).toThrow();
    expect(() => begin({ requireWarm: true })).toThrow(/warm/);
    expect(fs.existsSync(root)).toBe(false);
  });

  it.each(['Artifacts', 'DataStore'])(
    'reuses %s in place, then recovers after abrupt termination',
    (store) => {
      const session = begin();
      imported('good', store);
      session.publish();
      const cp = vi.spyOn(fs, 'cpSync');
      begin();
      expect(cp).not.toHaveBeenCalled();
      imported('interrupted', store);
      begin({ requireWarm: true });
      expect(item()).toBe('good');
      expect(fs.readFileSync(path.join(library, 'ShaderCache', 'item'), 'utf8')).toBe('good');
    },
  );

  it.each(['snapshot', 'rotate'] as const)(
    'preserves only identical tracked DLLs after a %s restore',
    (transfer) => {
      const opts = { preserveDllTimestamps: true, transfer };
      const assets = path.join(projectPath, 'Assets', 'Plugins');
      fs.mkdirSync(assets, { recursive: true });
      const dll = path.join(assets, 'my plugin.dll');
      const changed = path.join(assets, 'Changed.dll');
      const untracked = path.join(assets, 'Ignored.dll');
      const pointer = path.join(assets, 'Pointer.dll');
      const older = path.join(assets, 'Older.dll');
      const linked = path.join(assets, 'Linked.dll');
      const old = 1600000000,
        fresh = 1700000000;
      for (const file of [dll, changed, pointer, older, linked]) {
        fs.writeFileSync(
          file,
          file === pointer
            ? 'version https://git-lfs.github.com/spec/v1'.padEnd(600, ' ')
            : Buffer.alloc(1024, 4),
        );
        fs.utimesSync(file, old, old);
      }
      execFileSync('git', ['init', '-q'], { cwd: projectPath });
      execFileSync('git', ['add', '-f', 'Assets'], { cwd: projectPath });
      const first = begin(opts);
      imported('valid');
      first.publish();
      clear();
      fs.writeFileSync(changed, Buffer.alloc(1024, 5));
      fs.writeFileSync(untracked, Buffer.alloc(1024, 4));
      fs.linkSync(linked, path.join(base, 'shared.dll'));
      for (const file of [dll, changed, untracked, pointer, linked])
        fs.utimesSync(file, fresh, fresh);
      fs.utimesSync(older, old - 30, old - 30);
      begin(opts);
      expect(fs.statSync(dll).mtimeMs).toBe(old * 1000);
      expect(fs.statSync(older).mtimeMs).toBe((old - 30) * 1000);
      for (const file of [changed, pointer, untracked, linked])
        expect(fs.statSync(file).mtimeMs).toBe(fresh * 1000);
      fs.utimesSync(dll, fresh, fresh);
      clear();
      begin();
      expect(fs.statSync(dll).mtimeMs).toBe(fresh * 1000);
    },
  );

  it('keeps the only seed through a cancelled rotation, then uses same-volume rename', () => {
    let tick = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => ++tick);
    const opts = { transfer: 'rotate' as const };
    const first = begin(opts);
    imported('first');
    first.publish();
    expect(fs.existsSync(library)).toBe(false);
    const next = begin(opts);
    expect(entries()).toHaveLength(1);
    imported('next');
    next.publish();
    expect(entries()).toHaveLength(2);
    const cp = vi.spyOn(fs, 'cpSync');
    begin(opts);
    expect(cp).not.toHaveBeenCalled();
    expect(item()).toBe('next');
    expect(entries()).toHaveLength(1);
    imported('interrupted');
    begin(opts);
    expect(item()).toBe('first');
  });

  it('defers consuming restores and pruning while a publisher owns the slot', () => {
    const opts = { transfer: 'rotate' as const };
    for (let i = 0; i < 2; i++) {
      const session = begin(opts);
      imported('good' + i);
      session.publish();
    }
    const lock = path.join(path.dirname(entries()[0]), '.rotation-lock');
    fs.mkdirSync(lock);
    const third = begin(opts);
    expect(entries()).toHaveLength(3);
    third.publish();
    expect(entries()).toHaveLength(4);
    fs.rmdirSync(lock);
    const fourth = begin(opts);
    expect(entries()).toHaveLength(2);
    fourth.publish();
    expect(entries()).toHaveLength(2);
  });

  it('keeps older and fallback seeds untouched when a newer snapshot is damaged', () => {
    const first = begin();
    imported('good');
    first.publish();
    const second = begin();
    imported('bad');
    second.publish();
    clear();
    for (const entry of entries()) {
      if (fs.readFileSync(path.join(entry, 'SourceAssetDB'), 'utf8') === 'bad')
        fs.truncateSync(path.join(entry, 'ArtifactDB'));
    }
    begin({ requireWarm: true });
    expect(item()).toBe('good');
  });

  it('separates platforms, editor versions and scopes but can explicitly borrow a seed', () => {
    const first = begin();
    imported('seed');
    first.publish();
    clear();
    const requireWarm = { requireWarm: true };
    expect(() => begin(requireWarm, { targetPlatform: 'iOS' })).toThrow();
    expect(() => begin(requireWarm, { editorVersion: '6000.8.0f1' })).toThrow();
    expect(() => begin({ ...requireWarm, scope: 'other' })).toThrow();
    const other = path.join(base, 'worker');
    const session = begin({
      ...requireWarm,
      scope: 'other',
      fallbackScopes: ['sample'],
      root: other,
      seeds: [root],
      readOnly: true,
    });
    expect(item()).toBe('seed');
    imported('fork');
    session.publish();
    expect(fs.existsSync(other)).toBe(false);
    clear();
    begin(requireWarm);
    expect(item()).toBe('seed');
  });

  it('prefers matching package state to branch, then falls back instead of going cold', () => {
    const dir = path.join(projectPath, 'Packages');
    fs.mkdirSync(dir);
    const manifest = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifest, 'A');
    const first = begin();
    imported('match');
    first.publish();
    clear();
    fs.writeFileSync(manifest, 'B');
    const second = begin({}, { branch: 'pr' });
    expect(item()).toBe('match');
    imported('other');
    second.publish();
    clear();
    fs.writeFileSync(manifest, 'A');
    begin({ requireWarm: true }, { branch: 'pr' });
    expect(item()).toBe('match');
  });

  it('keeps two good generations alongside a single failed-build floor', () => {
    for (let i = 0; i < 5; i++) {
      const session = begin();
      imported('game' + i);
      session.publish(i < 3 ? 'complete' : 'floor');
      clear();
    }
    expect(entries()).toHaveLength(3);
    begin();
    expect(item()).toMatch(/^game[012]$/);
  });

  it('restores a sealed copy after a build outside generations used the workspace', () => {
    const session = begin();
    imported('good');
    session.publish();
    LibraryGenerations.discardReceipt(projectPath);
    fs.writeFileSync(path.join(library, 'Bee', 'item'), 'dirty');
    begin({ requireWarm: true });
    expect(item()).toBe('good');
  });

  it('has no receipt to discard in a project that never used generations', () => {
    expect(() => LibraryGenerations.discardReceipt(projectPath)).not.toThrow();
    imported('ordinary');
    LibraryGenerations.discardReceipt(projectPath);
    expect(item()).toBe('ordinary');
  });

  it('reports a receipt it cannot discard without failing the ordinary build', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
      throw new Error('denied');
    });
    expect(() => LibraryGenerations.discardReceipt(projectPath)).not.toThrow();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('denied'));
  });

  it.each(['snapshot', 'rotate'] as const)(
    'refuses to %s a Library that holds unhydrated LFS binaries',
    (transfer) => {
      const session = begin({ transfer });
      imported('poisoned');
      const cached = path.join(library, 'PackageCache', 'com.example.native');
      fs.mkdirSync(cached, { recursive: true });
      fs.writeFileSync(
        path.join(cached, 'Native.dll'),
        'version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 1\n',
      );
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      session.publish();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('Native.dll'));
      expect(fs.existsSync(root)).toBe(false);
      expect(item()).toBe('poisoned');
    },
  );

  it('warms the next run when a first adoption is killed right after publishing', () => {
    const killed = path.join(base, 'killed');
    imported('adopted');
    const session = begin();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      rename(from, to);
      fs.cpSync(projectPath, killed, { recursive: true });
    });
    session.publish();
    vi.restoreAllMocks();
    begin({ requireWarm: true }, { projectPath: killed });
    expect(fs.readFileSync(path.join(killed, 'Library', 'Bee', 'item'), 'utf8')).toBe('adopted');
  });

  it.each(['marker write', 'store rename'])(
    'leaves a workspace unmanaged when its first publication fails at the %s',
    (step) => {
      const seed = begin();
      imported('older');
      seed.publish();
      clear();
      imported('unmanaged');
      const session = begin();
      const owner = path.join(library, '.game-ci-managed');
      if (step === 'store rename') {
        vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
          throw new Error('store went away');
        });
      } else {
        const write = fs.writeFileSync;
        vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
          write(file, file === owner ? '' : data, options);
          if (file === owner) throw new Error('disk full');
        });
      }
      session.publish();
      vi.restoreAllMocks();
      expect(fs.existsSync(owner)).toBe(false);
      begin();
      expect(item()).toBe('unmanaged');
    },
  );

  it('respects a disk reserve on both staging paths without consuming a donor', () => {
    const first = begin();
    imported('good');
    first.publish();
    clear();
    vi.spyOn(fs, 'statfsSync').mockReturnValue({ bsize: 4096, bavail: 1 } as any);
    expect(() => begin({ requireWarm: true, minFreeGiB: 1 })).toThrow(/warm/);
    expect(fs.existsSync(library)).toBe(false);
    const second = begin({ minFreeGiB: 1 });
    imported('new');
    second.publish();
    expect(entries()).toHaveLength(1);
    expect(item()).toBe('new');
  });

  it('preserves unmanaged workspace files and ignores interrupted publishes', () => {
    const first = begin();
    imported('stable');
    first.publish();
    clear();
    const partial = path.join(path.dirname(entries()[0]), '.stage-aborted');
    fs.mkdirSync(partial);
    imported('unmanaged');
    begin();
    expect(item()).toBe('unmanaged');
    clear();
    const second = begin();
    vi.spyOn(fs, 'cpSync').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => second.publish()).not.toThrow();
    expect(entries()).toHaveLength(2);
    expect(item()).toBe('stable');
  });
});
