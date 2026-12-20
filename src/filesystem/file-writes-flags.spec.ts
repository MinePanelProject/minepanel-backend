import { ConfigService } from '@nestjs/config';
import { readFilesystemConfig } from './filesystem-config';

const configFor = (values: Record<string, string>): ConfigService => new ConfigService(values);

describe('filesystem writes flag chaining', () => {
  it('enables writes only with the master filesystem flag', () => {
    const base = readFilesystemConfig(
      configFor({ SERVER_FILESYSTEM_ENABLED: 'false', SERVER_FILESYSTEM_WRITES_ENABLED: 'true' }),
    );
    expect(base.writesEnabled).toBe(false);
    expect(base.fileManagerEnabled).toBe(false);
    const enabled = readFilesystemConfig(
      configFor({ SERVER_FILESYSTEM_ENABLED: 'true', SERVER_FILESYSTEM_WRITES_ENABLED: 'true' }),
    );
    expect(enabled.writesEnabled).toBe(true);
    expect(enabled.fileManagerEnabled).toBe(false);
  });

  it('requires effective writes for the file manager', () => {
    const enabled = readFilesystemConfig(
      configFor({
        SERVER_FILESYSTEM_ENABLED: 'true',
        SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
        SERVER_FILE_MANAGER_ENABLED: 'true',
      }),
    );
    expect(enabled.fileManagerEnabled).toBe(true);
    const chainedOff = readFilesystemConfig(
      configFor({
        SERVER_FILESYSTEM_ENABLED: 'true',
        SERVER_FILESYSTEM_WRITES_ENABLED: 'false',
        SERVER_FILE_MANAGER_ENABLED: 'true',
      }),
    );
    expect(chainedOff.writesEnabled).toBe(false);
    expect(chainedOff.fileManagerEnabled).toBe(false);
  });

  it('marks invalid exact flags without enabling either surface', () => {
    const config = readFilesystemConfig(
      configFor({
        SERVER_FILESYSTEM_ENABLED: 'true',
        SERVER_FILESYSTEM_WRITES_ENABLED: 'yes',
        SERVER_FILE_MANAGER_ENABLED: '1',
      }),
    );
    expect(config.writesInvalidFlag).toBe(true);
    expect(config.fileManagerInvalidFlag).toBe(true);
    expect(config.writesEnabled).toBe(false);
    expect(config.fileManagerEnabled).toBe(false);
  });
});
