import { promises as fs } from 'node:fs';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ZodType } from 'zod';
import { BackupHelperUnavailableError } from './backup.errors';
import {
  type BackupStatusPayload,
  backupStatusSchema,
  type CapacityPayload,
  capacitySchema,
  readinessSchema,
  type VerifyArtifactPayload,
  verifyArtifactStatusSchema,
} from './backup-protocol';
import { readFilesystemConfig } from './filesystem-config';

const REQUEST_TIMEOUT_MS = 5_000;
const VERIFY_TIMEOUT_MS = 30 * 60 * 1000;
const ARCHIVE_HEADER = 'x-minepanel-expected-manifest-sha256';

export type HelperCreatePayload = {
  serverId: string;
  backupId: string;
  minecraftVersion: string;
  deadlineAt: string;
  limits: {
    archiveBytes: number;
    sourceBytes: number;
    entries: number;
    fileBytes: number;
    durationMs: number;
  };
};

export type HelperRequestBody = HelperCreatePayload | Record<string, never>;

export type HelperArchiveResponse = {
  response: Response;
  abort: () => void;
};

@Injectable()
export class HelperClient {
  constructor(private readonly configService: ConfigService) {}

  async health(): Promise<{ sourceRoot: { device: string; inode: string } }> {
    const data = await this.request('GET', '/healthz', readinessSchema);
    if (data === null) throw new BackupHelperUnavailableError();
    return { sourceRoot: data.sourceRoot };
  }

  async capacity(): Promise<CapacityPayload> {
    const data = await this.request('GET', '/v1/capacity', capacitySchema);
    if (data === null) throw new BackupHelperUnavailableError();
    return data;
  }

  async create(payload: HelperCreatePayload): Promise<BackupStatusPayload> {
    const data = await this.request('POST', '/v1/backups', backupStatusSchema, payload);
    if (data === null) throw new BackupHelperUnavailableError();
    return data;
  }

  async status(serverId: string, backupId: string): Promise<BackupStatusPayload | null> {
    return this.request(
      'GET',
      `/v1/backups/${serverId}/${backupId}`,
      backupStatusSchema,
      undefined,
      true,
    );
  }

  async cancel(serverId: string, backupId: string): Promise<BackupStatusPayload | null> {
    return this.request(
      'POST',
      `/v1/backups/${serverId}/${backupId}/cancel`,
      backupStatusSchema,
      {},
      true,
    );
  }

  async verifyArtifact(
    serverId: string,
    backupId: string,
    payload: VerifyArtifactPayload,
  ): Promise<'VERIFYING' | 'VERIFIED' | 'NOT_FOUND' | 'CONFLICT'> {
    const response = await this.fetchHelper(
      'POST',
      `/v1/backups/${serverId}/${backupId}/verify`,
      payload,
      VERIFY_TIMEOUT_MS,
    );
    if (response.status === 404) return 'NOT_FOUND';
    if (response.status === 409) return 'CONFLICT';
    if (response.status === 202 || response.status === 200) {
      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        throw new BackupHelperUnavailableError();
      }
      const parsed = verifyArtifactStatusSchema.safeParse(raw);
      if (!parsed.success) throw new BackupHelperUnavailableError();
      return parsed.data.status;
    }
    throw new BackupHelperUnavailableError();
  }

  async openArchive(
    serverId: string,
    backupId: string,
    manifestSha256: string,
  ): Promise<HelperArchiveResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchHelper(
        'GET',
        `/v1/backups/${serverId}/${backupId}/archive`,
        undefined,
        undefined,
        { [ARCHIVE_HEADER]: manifestSha256 },
        controller.signal,
      );
      return { response, abort: () => controller.abort() };
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchHelper(
    method: 'GET' | 'POST',
    path: string,
    body?: HelperRequestBody | VerifyArtifactPayload,
    timeoutMs?: number,
    extraHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const config = readFilesystemConfig(this.configService);
    if (config.helperUrl === null || config.tokenFile === null) {
      throw new BackupHelperUnavailableError();
    }
    let token: string;
    try {
      token = (await fs.readFile(config.tokenFile, 'utf8')).replace(/\n$/u, '');
    } catch {
      throw new BackupHelperUnavailableError();
    }
    if (token.length === 0) throw new BackupHelperUnavailableError();
    const headers = new Headers();
    headers.set('authorization', `Bearer ${token}`);
    for (const [name, value] of Object.entries(extraHeaders ?? {})) headers.set(name, value);
    const init: RequestInit = {
      method,
      headers,
      redirect: 'error',
    };
    if (signal !== undefined) init.signal = signal;
    else if (timeoutMs !== undefined) init.signal = AbortSignal.timeout(timeoutMs);
    if (body !== undefined) {
      headers.set('content-type', 'application/json');
      init.body = JSON.stringify(body);
    }
    try {
      return await fetch(`${config.helperUrl.replace(/\/$/u, '')}${path}`, init);
    } catch {
      throw new BackupHelperUnavailableError();
    }
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    schema: ZodType<T>,
    body?: HelperRequestBody,
    allowNotFound = false,
  ): Promise<T | null> {
    const config = readFilesystemConfig(this.configService);
    if (config.helperUrl === null || config.tokenFile === null) {
      throw new BackupHelperUnavailableError();
    }

    let token: string;
    try {
      token = (await fs.readFile(config.tokenFile, 'utf8')).replace(/\n$/u, '');
    } catch {
      throw new BackupHelperUnavailableError();
    }
    if (token.length === 0) throw new BackupHelperUnavailableError();

    const headers = new Headers();
    headers.set('authorization', `Bearer ${token}`);
    const init: RequestInit = {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (body !== undefined) {
      headers.set('content-type', 'application/json');
      init.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetch(`${config.helperUrl.replace(/\/$/u, '')}${path}`, init);
    } catch {
      throw new BackupHelperUnavailableError();
    }

    if (response.status === 404 && allowNotFound) return null;
    if (!response.ok) throw new BackupHelperUnavailableError();

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new BackupHelperUnavailableError();
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new BackupHelperUnavailableError();
    return parsed.data;
  }
}
