import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnityProject } from './unity-project.ts';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'game-ci-unity-project-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Project', () => {
  describe('libraryFolder', () => {
    it('does not throw', () => {
      expect(() => UnityProject.libraryFolder).not.toThrow();
    });

    it('returns a string', () => {
      expect(typeof UnityProject.libraryFolder).toStrictEqual('string');
    });
  });

  describe('getLibraryFolder', () => {
    it('returns a string', () => {
      expect(typeof UnityProject.getLibraryFolder('.')).toStrictEqual('string');
    });

    it('includes the project path', () => {
      expect(UnityProject.getLibraryFolder('./test-project')).toContain('test-project');
    });
  });

  describe('assertAssetsDirectory', () => {
    it('accepts a project with an Assets directory', () => {
      const projectPath = makeTempProject();
      mkdirSync(join(projectPath, 'Assets'));

      expect(() => UnityProject.assertAssetsDirectory(projectPath)).not.toThrow();
    });

    it('rejects a project whose empty Assets directory was omitted by git', () => {
      const projectPath = makeTempProject();
      mkdirSync(join(projectPath, 'ProjectSettings'));

      expect(() => UnityProject.assertAssetsDirectory(projectPath)).toThrow(/No Assets directory found/);
      expect(() => UnityProject.assertAssetsDirectory(projectPath)).toThrow(/Assets\/\.gitkeep/);
    });
  });
});
