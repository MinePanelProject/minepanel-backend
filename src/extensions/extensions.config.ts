import path from 'node:path';

export const SERVER_EXTENSIONS_ENABLED_ENV = 'SERVER_EXTENSIONS_ENABLED';
export const SERVER_EXTENSIONS_WRITES_ENABLED_ENV = 'SERVER_EXTENSIONS_WRITES_ENABLED';
export const SERVER_EXTENSIONS_CONTROL_DIR_ENV = 'SERVER_EXTENSIONS_CONTROL_DIR';

export const EXTENSIONS_BOOT_SNAPSHOT = Symbol('EXTENSIONS_BOOT_SNAPSHOT');

export type ExtensionsFlagState = { value: boolean; invalid: boolean };

export const parseExtensionsFlag = (raw: string | undefined): ExtensionsFlagState => {
  if (raw === 'true') return { value: true, invalid: false };
  if (raw === 'false' || raw === undefined || raw === '') return { value: false, invalid: false };
  return { value: false, invalid: true };
};

export const parseExtensionsControlDir = (raw: string | undefined): string | null => {
  if (raw === undefined || raw.length === 0 || raw !== raw.trim()) return null;
  if (!path.isAbsolute(raw)) return null;
  if (raw.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..')) return null;
  return path.resolve(raw) === raw ? raw : null;
};

export interface ExtensionsBootSnapshot {
  readonly enabled: boolean;
  readonly writesRequested: boolean;
  readonly writesEnabled: boolean;
  readonly controlDir: string | null;
  readonly warnings: readonly string[];
}

/**
 * The flag-off Gate B increment 2 admission implementation exists, but the
 * effective write path stays uninstalled: the master flag gates the read
 * surface and ingress, the writes flag is parsed and advertised for contract
 * completeness, and mutations stay fail-closed until enablement evidence.
 */
export const EXTENSIONS_WRITE_PATH_INSTALLED = false;

export const resolveExtensionsBootSnapshot = (configService: {
  get: (key: string) => string | undefined;
}): ExtensionsBootSnapshot => {
  const warnings: string[] = [];
  const master = parseExtensionsFlag(configService.get(SERVER_EXTENSIONS_ENABLED_ENV));
  const writes = parseExtensionsFlag(configService.get(SERVER_EXTENSIONS_WRITES_ENABLED_ENV));
  if (master.invalid) {
    warnings.push(
      `${SERVER_EXTENSIONS_ENABLED_ENV} must be exactly "true" or "false"; extensions disabled`,
    );
  }
  if (writes.invalid) {
    warnings.push(
      `${SERVER_EXTENSIONS_WRITES_ENABLED_ENV} must be exactly "true" or "false"; extension writes disabled`,
    );
  }
  if (writes.value && !master.value) {
    warnings.push(
      `${SERVER_EXTENSIONS_WRITES_ENABLED_ENV} requires ${SERVER_EXTENSIONS_ENABLED_ENV}=true; extension writes disabled`,
    );
  }
  if (master.value && writes.value && !EXTENSIONS_WRITE_PATH_INSTALLED) {
    warnings.push(
      `${SERVER_EXTENSIONS_WRITES_ENABLED_ENV} is true but no extension write path is installed yet; writes remain disabled`,
    );
  }
  const rawControlDir = configService.get(SERVER_EXTENSIONS_CONTROL_DIR_ENV);
  const controlDir = parseExtensionsControlDir(rawControlDir);
  if (rawControlDir !== undefined && rawControlDir !== '' && controlDir === null) {
    warnings.push(
      `${SERVER_EXTENSIONS_CONTROL_DIR_ENV} must be a canonical absolute path; extension control custody unavailable`,
    );
  }
  return Object.freeze({
    enabled: master.value,
    writesRequested: writes.value,
    // Writes stay fail-closed until enablement evidence, even when both boot
    // flags are true; the boot snapshot advertises the effective capability.
    writesEnabled: master.value && writes.value && EXTENSIONS_WRITE_PATH_INSTALLED,
    controlDir,
    warnings: Object.freeze([...warnings]),
  });
};

export const warnOnInvalidExtensionsFlags = (
  configService: { get: (key: string) => string | undefined },
  logger: { warn: (message: string, context?: string) => void },
): void => {
  for (const warning of resolveExtensionsBootSnapshot(configService).warnings) {
    logger.warn(warning, 'ExtensionsConfig');
  }
};
