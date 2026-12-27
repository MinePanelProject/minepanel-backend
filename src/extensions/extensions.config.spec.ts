import {
  EXTENSIONS_WRITE_PATH_INSTALLED,
  parseExtensionsControlDir,
  parseExtensionsFlag,
  resolveExtensionsBootSnapshot,
} from './extensions.config';

const configFor = (values: Record<string, string | undefined>) => ({
  get: (key: string) => values[key],
});

describe('extensions config flags', () => {
  it('parses only exact true/false and treats invalid as off', () => {
    expect(parseExtensionsFlag('true')).toEqual({ value: true, invalid: false });
    expect(parseExtensionsFlag('false')).toEqual({ value: false, invalid: false });
    expect(parseExtensionsFlag(undefined)).toEqual({ value: false, invalid: false });
    expect(parseExtensionsFlag('')).toEqual({ value: false, invalid: false });
    for (const raw of ['TRUE', '1', 'yes', ' true', 'true ', 'on']) {
      expect(parseExtensionsFlag(raw)).toEqual({ value: false, invalid: true });
    }
  });

  it('defaults both flags false and writes require master', () => {
    const off = resolveExtensionsBootSnapshot(configFor({}));
    expect(off.enabled).toBe(false);
    expect(off.writesEnabled).toBe(false);
    expect(off.warnings).toEqual([]);

    const writesOnly = resolveExtensionsBootSnapshot(
      configFor({ SERVER_EXTENSIONS_WRITES_ENABLED: 'true' }),
    );
    expect(writesOnly.enabled).toBe(false);
    expect(writesOnly.writesRequested).toBe(true);
    expect(writesOnly.writesEnabled).toBe(false);
    expect(writesOnly.warnings.some((warning) => warning.includes('requires'))).toBe(true);

    const both = resolveExtensionsBootSnapshot(
      configFor({
        SERVER_EXTENSIONS_ENABLED: 'true',
        SERVER_EXTENSIONS_WRITES_ENABLED: 'true',
      }),
    );
    expect(both.enabled).toBe(true);
    expect(both.writesRequested).toBe(true);
    expect(both.writesEnabled).toBe(false);
    expect(EXTENSIONS_WRITE_PATH_INSTALLED).toBe(false);
    expect(both.warnings.some((warning) => warning.includes('no extension write path'))).toBe(true);
  });

  it('warns on invalid flags and invalid control dir', () => {
    const snapshot = resolveExtensionsBootSnapshot(
      configFor({
        SERVER_EXTENSIONS_ENABLED: 'yes',
        SERVER_EXTENSIONS_WRITES_ENABLED: '1',
        SERVER_EXTENSIONS_CONTROL_DIR: 'relative/path',
      }),
    );
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.writesEnabled).toBe(false);
    expect(snapshot.controlDir).toBeNull();
    expect(snapshot.warnings).toHaveLength(3);
  });

  it('accepts only canonical absolute control dirs', () => {
    expect(parseExtensionsControlDir('/var/lib/minepanel/extensions-v1/control')).toBe(
      '/var/lib/minepanel/extensions-v1/control',
    );
    expect(parseExtensionsControlDir('/var/lib/../etc')).toBeNull();
    expect(parseExtensionsControlDir(' /var/lib/x')).toBeNull();
    expect(parseExtensionsControlDir('/var/lib/x/')).toBeNull();
  });
});
