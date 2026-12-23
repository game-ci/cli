import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FloatingLeases } from './floating-leases.ts';

let cliStoragePath: string;

const optionsFor = (options: Record<string, string> = {}) =>
  ({ cliStoragePath, currentWorkDir: '/work/one', unityLicensingServer: 'http://ls:8080', ...options }) as any;

const record = (options: any, ...leases: string[]) =>
  leases.forEach((lease) => fs.writeFileSync(path.join(FloatingLeases.prepare(options), lease), ''));

describe('FloatingLeases', () => {
  beforeEach(() => {
    cliStoragePath = fs.mkdtempSync(path.join(os.tmpdir(), 'floating-leases-'));
  });

  afterEach(() => {
    fs.rmSync(cliStoragePath, { recursive: true, force: true });
  });

  it('has no leases before an activation', () => {
    expect(FloatingLeases.read(optionsFor())).toEqual([]);
  });

  it('reads every recorded lease', () => {
    record(optionsFor(), 'lease-one', 'lease-two');

    expect(FloatingLeases.read(optionsFor())).toEqual(['lease-one', 'lease-two']);
  });

  it.each([
    ['working directory', { currentWorkDir: '/work/two' }],
    ['licence server', { unityLicensingServer: 'http://other:8080' }],
  ])('keeps leases of another %s apart', (_difference, difference) => {
    record(optionsFor(), 'lease-one');

    expect(FloatingLeases.read(optionsFor(difference))).toEqual([]);
  });

  it('forgets a returned lease and keeps the others, also one recorded during the return', () => {
    record(optionsFor(), 'lease-one', 'lease-two');
    const beforeReturn = FloatingLeases.read(optionsFor());
    record(optionsFor(), 'lease-three');

    FloatingLeases.forget(optionsFor(), beforeReturn[0]);

    expect(FloatingLeases.read(optionsFor())).toEqual(['lease-three', 'lease-two']);
  });

  it('leaves no file behind when the last lease is returned', () => {
    record(optionsFor(), 'lease-one');

    FloatingLeases.forget(optionsFor(), 'lease-one');

    expect(fs.readdirSync(FloatingLeases.directory(optionsFor()))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the records readable by this user only', () => {
    const directory = FloatingLeases.prepare(optionsFor());

    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  });

  it.each([
    [{ unityLicensingMethod: 'auto', unityLicensingServer: 'http://ls:8080' }, true],
    [{ unityLicensingMethod: 'floating', unityLicensingServer: '' }, true],
    [{ unityLicensingMethod: 'auto', unityLicensingServer: '' }, false],
    [{ unityLicensingMethod: 'serial', unityLicensingServer: 'http://ls:8080' }, false],
  ])('answers whether %p uses a floating licence', (options, expected) => {
    expect(FloatingLeases.areUsedBy(optionsFor(options))).toBe(expected);
  });
});
