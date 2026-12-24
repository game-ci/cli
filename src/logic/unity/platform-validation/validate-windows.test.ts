import { describe, it, expect } from 'bun:test';
import type { Options } from '../../../dependencies.ts';
import { ValidateWindows } from './validate-windows.ts';

// Android needs no Visual Studio or Windows SDK, so only the licence check runs.
const validate = (licence: Partial<Options>) => () =>
  ValidateWindows.validate({ targetPlatform: 'Android', ...licence } as Options);

describe('ValidateWindows', () => {
  it('accepts a licensing server without an email and password', () => {
    expect(validate({ unityLicensingServer: 'http://license.example:8080' })).not.toThrow();
  });

  it.each(['auto', 'floating'])('accepts a licensing server alone for the %s method', (unityLicensingMethod) => {
    expect(validate({ unityLicensingServer: 'http://license.example:8080', unityLicensingMethod })).not.toThrow();
  });

  // These methods never contact the server, so it cannot stand in for the account.
  it.each(['personal', 'serial', 'file'])('rejects a licensing server alone for the %s method', (unityLicensingMethod) => {
    expect(validate({ unityLicensingServer: 'http://license.example:8080', unityLicensingMethod })).toThrow(
      'unityEmail (UNITY_EMAIL) and unityPassword (UNITY_PASSWORD)',
    );
  });

  it('accepts an email and password without a licensing server', () => {
    expect(validate({ unityEmail: 'ci@example.com', unityPassword: 'secret' })).not.toThrow();
  });

  it.each([
    ['an email without a password', { unityEmail: 'ci@example.com' }],
    ['a password without an email', { unityPassword: 'secret' }],
  ])('rejects %s', (_case, licence) => {
    expect(validate(licence)).toThrow('unityLicensingServer (UNITY_LICENSING_SERVER)');
  });

  it('names both ways to authenticate when neither is set', () => {
    expect(validate({})).toThrow(
      'Please make sure to set the unityLicensingServer (UNITY_LICENSING_SERVER) parameter, or the unityEmail (UNITY_EMAIL) and unityPassword (UNITY_PASSWORD) parameters.',
    );
  });
});
