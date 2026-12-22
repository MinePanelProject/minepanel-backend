import path from 'node:path';
import type { ConfigService } from '@nestjs/config';

export type FilesystemConfig = {
  enabled: boolean;
  invalidFlag: boolean;
  restoreEnabled: boolean;
  restoreInvalidFlag: boolean;
  writesEnabled: boolean;
  writesInvalidFlag: boolean;
  fileManagerEnabled: boolean;
  fileManagerInvalidFlag: boolean;
  helperUrl: string | null;
  tokenFile: string | null;
  fsFilesHelperUrl: string | null;
  fsFilesHelperTokenFile: string | null;
  quotaBytes: number | null;
  backupPathHost: string | null;
  restoreStagePathHost: string | null;
  dataPathHost: string | null;
  dataBindSource: string | null;
  hostProofDir: string | null;
  restoreStageRoot: string;
  workerImage: string | null;
  deploymentId: string | null;
  bootId: string | null;
};

const HELPER_URL = /^https?:\/\/[^/?#@\s]+$/u;
const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export const isCanonicalUuidV4 = (value: string): boolean => CANONICAL_UUID_V4.test(value);

type FilesystemFlagState = { enabled: boolean; invalid: boolean };

const parseFlag = (value: string | undefined): FilesystemFlagState => {
  if (value === 'true') return { enabled: true, invalid: false };
  if (value === 'false') return { enabled: false, invalid: false };
  if (value === undefined || value === '') return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
};

const parseHelperUrl = (value: string | undefined): string | null => {
  if (value === undefined || value === '') return null;
  if (!HELPER_URL.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    return value;
  } catch {
    return null;
  }
};

const parseWorkerImage = (value: string | undefined): string | null => {
  if (value === undefined || value === '') return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.\-/:@]{0,255}$/u.test(value)) return null;
  return value;
};

const parseTokenFile = (value: string | undefined): string | null => {
  if (value === undefined || value === '') return null;
  if (!path.isAbsolute(value) || value !== value.trim()) return null;
  return value;
};

const parseCanonicalAbsolute = (value: string | undefined): string | null => {
  if (value === undefined || value.length === 0 || value !== value.trim()) return null;
  if (!path.isAbsolute(value)) return null;
  if (value.split(/[\\/]+/u).some((segment) => segment === '.' || segment === '..')) return null;
  return path.resolve(value) === value ? value : null;
};

const parseQuota = (value: string | undefined): number | null => {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export const readFilesystemConfig = (configService: ConfigService): FilesystemConfig => {
  const flag = parseFlag(configService.get<string>('SERVER_FILESYSTEM_ENABLED'));
  const restoreFlag = parseFlag(configService.get<string>('SERVER_FILESYSTEM_RESTORE_ENABLED'));
  const writesFlag = parseFlag(configService.get<string>('SERVER_FILESYSTEM_WRITES_ENABLED'));
  const managerFlag = parseFlag(configService.get<string>('SERVER_FILE_MANAGER_ENABLED'));
  const writesEnabled = flag.enabled && writesFlag.enabled;

  return {
    enabled: flag.enabled,
    invalidFlag: flag.invalid,
    restoreEnabled: restoreFlag.enabled,
    restoreInvalidFlag: restoreFlag.invalid,
    writesEnabled,
    writesInvalidFlag: writesFlag.invalid,
    fileManagerEnabled: writesEnabled && managerFlag.enabled,
    fileManagerInvalidFlag: managerFlag.invalid,
    helperUrl: parseHelperUrl(configService.get<string>('FS_HELPER_URL')),
    tokenFile: parseTokenFile(configService.get<string>('FS_HELPER_TOKEN_FILE')),
    fsFilesHelperUrl: parseHelperUrl(configService.get<string>('FS_FILES_HELPER_URL')),
    fsFilesHelperTokenFile: parseTokenFile(configService.get<string>('FS_FILES_HELPER_TOKEN_FILE')),
    quotaBytes: parseQuota(configService.get<string>('FS_BACKUP_QUOTA_BYTES')),
    backupPathHost: parseCanonicalAbsolute(configService.get<string>('FS_BACKUP_PATH_HOST')),
    restoreStagePathHost: parseCanonicalAbsolute(
      configService.get<string>('FS_RESTORE_STAGE_PATH_HOST'),
    ),
    dataPathHost: parseCanonicalAbsolute(configService.get<string>('MC_DATA_PATH_HOST')),
    dataBindSource: parseCanonicalAbsolute(configService.get<string>('MC_DATA_BIND_SOURCE')),
    hostProofDir: parseCanonicalAbsolute(configService.get<string>('FS_RESTORE_HOST_PROOF_DIR')),
    restoreStageRoot:
      parseCanonicalAbsolute(configService.get<string>('FS_RESTORE_STAGE_ROOT')) ??
      '/restore-stage',
    workerImage: parseWorkerImage(configService.get<string>('FS_RESTORE_WORKER_IMAGE')),
    deploymentId: parseWorkerImage(configService.get<string>('FS_DEPLOYMENT_ID')),
    bootId: parseWorkerImage(configService.get<string>('FS_BOOT_ID')),
  };
};
