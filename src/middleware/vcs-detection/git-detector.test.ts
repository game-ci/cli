import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitDetector } from './git-detector.ts';
import { vcsDetection } from './index.ts';
import type { Options } from '../../dependencies.ts';

describe('GitDetector', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-ci-git-detector-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('isGitRepository', () => {
    it('returns false for a project path outside any git repository', async () => {
      expect(await new GitDetector(tempDir).isGitRepository()).toBe(false);
    });

    it('returns false for a project path that does not exist', async () => {
      expect(await new GitDetector(path.join(tempDir, 'missing')).isGitRepository()).toBe(false);
    });

    it('returns true for a project path inside a git repository', async () => {
      spawnSync('git', ['init', tempDir]);

      expect(await new GitDetector(tempDir).isGitRepository()).toBe(true);
    });
  });
});

describe('vcsDetection', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'game-ci-vcs-detection-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('leaves branch unset when the project path is not a git repository', async () => {
    // A Unity project whose only repository is an embedded package (game-ci/cli#341).
    await fs.mkdir(path.join(tempDir, 'Packages', 'com.example.package', '.git'), { recursive: true });
    const argv: Options = { _: [], $0: 'game-ci', projectPath: tempDir };

    await vcsDetection(argv);

    expect(argv.branch).toBeUndefined();
  });
});
