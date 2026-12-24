import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ServicesConfig } from './services-config.ts';

const TEMPLATE = path.join(import.meta.dirname, '../../../../dist/unity-config/services-config.json.template');

let cliDistPath: string;

const optionsFor = (options: Record<string, string> = {}) =>
  ({ cliDistPath, unityLicensingServer: 'http://one.example:8080', unityLicensingToolset: '', ...options }) as any;

const written = (options: any) =>
  JSON.parse(fs.readFileSync(path.join(ServicesConfig.directory(options), 'services-config.json'), 'utf8'));

describe('ServicesConfig', () => {
  beforeEach(() => {
    cliDistPath = fs.mkdtempSync(path.join(os.tmpdir(), 'services-config-'));
    fs.mkdirSync(path.join(cliDistPath, 'unity-config'));
    fs.copyFileSync(TEMPLATE, path.join(cliDistPath, 'unity-config', 'services-config.json.template'));
  });

  afterEach(() => {
    fs.rmSync(cliDistPath, { recursive: true, force: true });
  });

  it('points the licensing client at the licence server', () => {
    const options = optionsFor();

    ServicesConfig.write(options);

    expect(written(options).licensingServiceBaseUrl).toBe('http://one.example:8080');
    expect(written(options)).not.toHaveProperty('toolset');
    expect(written(options).enableEntitlementLicensing).toBe(true);
  });

  it('asks for the toolset when one is set', () => {
    const options = optionsFor({ unityLicensingToolset: 'pro,plus' });

    ServicesConfig.write(options);

    expect(written(options).toolset).toBe('pro,plus');
  });

  it.each([
    ['server', { unityLicensingServer: 'http://two.example:8080' }],
    ['toolset', { unityLicensingToolset: 'pro' }],
  ])('keeps the config of a run that uses another %s', (_difference, difference) => {
    const first = optionsFor();
    const second = optionsFor(difference);

    ServicesConfig.write(first);
    const before = written(first);
    ServicesConfig.write(second);

    expect(written(first)).toEqual(before);
    expect(written(second)).not.toEqual(before);
  });

  it('leaves an identical config alone, and nothing else in its folder', () => {
    const options = optionsFor();
    ServicesConfig.write(options);
    const file = path.join(ServicesConfig.directory(options), 'services-config.json');
    const { ino } = fs.statSync(file);

    ServicesConfig.write(options);

    expect(fs.statSync(file).ino).toBe(ino);
    expect(fs.readdirSync(ServicesConfig.directory(options))).toEqual(['services-config.json']);
  });

  it('writes an empty server when none is set', () => {
    const options = optionsFor({ unityLicensingServer: undefined as any });

    ServicesConfig.write(options);

    expect(written(options).licensingServiceBaseUrl).toBe('');
  });
});
