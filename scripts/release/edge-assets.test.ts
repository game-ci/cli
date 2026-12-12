import { describe, expect, it } from 'bun:test';
import { EdgeAssets } from './edge-assets';

const sha = (digit: string) => digit.repeat(40);

describe('EdgeAssets', () => {
  describe('forCommit', () => {
    it('names an archive after the commit it was built from', () => {
      expect(EdgeAssets.forCommit('game-ci-linux-x64.tar.gz', sha('a'))).toBe(`game-ci-linux-x64-${sha('a')}.tar.gz`);
    });

    it('names a checksum list after the commit it covers', () => {
      expect(EdgeAssets.forCommit('checksums.txt', sha('a'))).toBe(`checksums-${sha('a')}.txt`);
    });

    it('rejects anything but a full commit SHA', () => {
      expect(() => EdgeAssets.forCommit('game-ci-linux-x64.tar.gz', 'abc123')).toThrow('full commit SHA');
    });
  });

  describe('commitOf', () => {
    it('reads the commit back from a per-commit asset', () => {
      expect(EdgeAssets.commitOf(`game-ci-linux-arm64-${sha('b')}.tar.gz`)).toBe(sha('b'));
    });

    it('treats a rolling asset as belonging to no commit', () => {
      expect(EdgeAssets.commitOf('game-ci-linux-x64.tar.gz')).toBeNull();
    });
  });

  describe('stale', () => {
    const asset = (name: string, createdAt: string) => ({ name, createdAt });

    it('keeps the newest commits and lists every asset of the older ones', () => {
      const assets = [
        asset(`game-ci-linux-x64-${sha('1')}.tar.gz`, '2026-01-01T00:00:00Z'),
        asset(`checksums-${sha('1')}.txt`, '2026-01-01T00:00:01Z'),
        asset(`game-ci-linux-x64-${sha('2')}.tar.gz`, '2026-01-02T00:00:00Z'),
        asset(`game-ci-linux-x64-${sha('3')}.tar.gz`, '2026-01-03T00:00:00Z'),
      ];

      expect(EdgeAssets.stale(assets, 2)).toEqual([`game-ci-linux-x64-${sha('1')}.tar.gz`, `checksums-${sha('1')}.txt`]);
    });

    it('never lists the rolling assets', () => {
      const assets = [
        asset('game-ci-linux-x64.tar.gz', '2020-01-01T00:00:00Z'),
        asset(`game-ci-linux-x64-${sha('1')}.tar.gz`, '2026-01-01T00:00:00Z'),
      ];

      expect(EdgeAssets.stale(assets, 1)).toEqual([]);
    });

    it('orders commits by their newest asset, so a re-run commit counts as recent', () => {
      const assets = [
        asset(`game-ci-linux-x64-${sha('1')}.tar.gz`, '2026-01-01T00:00:00Z'),
        asset(`game-ci-linux-x64-${sha('2')}.tar.gz`, '2026-01-02T00:00:00Z'),
        asset(`checksums-${sha('1')}.txt`, '2026-01-03T00:00:00Z'),
      ];

      expect(EdgeAssets.stale(assets, 1)).toEqual([`game-ci-linux-x64-${sha('2')}.tar.gz`]);
    });
  });

  describe('newest', () => {
    // main: 1 -> 2 -> 3, and 9 is a commit git does not know.
    const history = ['1', '2', '3'].map(sha);
    const isAncestor = (older: string, newer: string): boolean | null => {
      if (![older, newer].every((commit) => history.includes(commit))) return null;
      return history.indexOf(older) <= history.indexOf(newer);
    };

    it('picks the commit every other published commit leads to, whatever the upload order', () => {
      expect(EdgeAssets.newest([sha('2'), sha('3'), sha('1')], isAncestor)).toBe(sha('3'));
    });

    it('skips commits git does not know', () => {
      expect(EdgeAssets.newest([sha('1'), sha('9'), sha('2')], isAncestor)).toBe(sha('2'));
    });

    it('has no answer without a known commit', () => {
      expect(EdgeAssets.newest([sha('9')], isAncestor)).toBeNull();
    });
  });

  describe('keepCommits', () => {
    it('defaults to 100', () => {
      expect(EdgeAssets.keepCommits(undefined)).toBe(100);
    });

    it('accepts a positive whole number', () => {
      expect(EdgeAssets.keepCommits('7')).toBe(7);
    });

    it.each(['oops', '0', '-1', '2.5', ''])('rejects %p, which would delete what it should keep', (value) => {
      expect(() => EdgeAssets.keepCommits(value)).toThrow('EDGE_KEEP_COMMITS');
    });
  });
});
