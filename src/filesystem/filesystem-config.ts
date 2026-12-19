import path from 'node:path';
import type { ConfigService } from '@nestjs/config';

export type FilesystemConfig = {
  enabled: boolean;
  invalidFlag: boolean;
  helperUrl: string | null;
  tokenFile: string | null;
  quotaBytes: number | null;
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

const parseTokenFile = (value: string | undefined): string | null => {
  if (value === undefined || value === '') return null;
  if (!path.isAbsolute(value) || value !== value.trim()) return null;
  return value;
};

const parseQuota = (value: string | undefined): number | null => {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export const readFilesystemConfig = (configService: ConfigService): FilesystemConfig => {
  const flag = parseFlag(configService.get<string>('SERVER_FILESYSTEM_ENABLED'));

  return {
    enabled: flag.enabled,
    invalidFlag: flag.invalid,
    helperUrl: parseHelperUrl(configService.get<string>('FS_HELPER_URL')),
    tokenFile: parseTokenFile(configService.get<string>('FS_HELPER_TOKEN_FILE')),
    quotaBytes: parseQuota(configService.get<string>('FS_BACKUP_QUOTA_BYTES')),
  };
};
